/**
 * The "first hour" play-through (tools/ac1999-playthrough.ts, TOOL.ac1999-playthrough): the steps a new
 * player takes in their first hour, each followed by a health check of the client, and the report.
 *
 * Everything here is browser-free: it drives a {@link PlaythroughDriver}, which the tool implements with
 * Playwright and the in-page agent API (window.__acAgent, docs/agent-play.md) and the tests implement with a
 * fake (tests/verify-ac1999-playthrough-tool.ts). A step never fakes a pass: when the world makes it
 * impossible (no vendor near, no caster held, no safe creature) it is skipped and says why.
 *
 * Health after every step (assessHealth): no inventory request still pending (acDebug.inventoryRequest),
 * the busy cursor count back to 0 (acDebug.cursorState().busy), no "one item at a time" line, no refusal
 * the step didn't expect (spew lines, chat lines that read as refusals, client_refusal telemetry), no
 * console error, and the player alive (a death aborts the run).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentItem, AgentObject, AgentResult, AgentSelf, AgentSpell, AgentVendor } from '../../packages/renderer/src/agent/types.ts';
import { VENDOR_ACCEPTABILITY, vendorInqAcceptability } from '../../packages/renderer/src/ui/VendorSellDrag.ts';
import { INVENTORY_KINDS, compassPoint } from '../../packages/renderer/src/agent/format.ts';
import { REFUSAL_TEXT, isNoticeCode, isSpewNotice } from '../../packages/renderer/src/telemetry/RefusalReporter.ts';
import { AC1999_TOWN_ROWS } from '../../packages/renderer/src/agent/towns1999.ts';
import { parseMapCoordsText } from '../../packages/shared/src/mapCoordsText.ts';
import { overlayFiles, rowsOf, sqlFiles } from '../build-monster-tables.ts';
import { LEDGE_ERAS } from './ledge-drop.ts';

// ── Driver ──────────────────────────────────────────────────────────────────

/** What the client says about itself between steps. */
export interface ClientProbe {
  /** AgentScreen: 'world', 'character-select', 'portal-space', … */
  screen: string;
  /** acDebug.inventoryRequest(): the pending inventory request, or null. */
  inventoryRequest: unknown;
  /** acDebug.cursorState().busy: retail's m_cBusy. */
  busy: number;
  dead: boolean;
  /** Health as a fraction of its max, when in the world. */
  health: number | null;
  character: string | null;
  /** The server's count of the character's deaths (PropertyInt NumDeaths 43), where the page shows it. */
  deaths?: number | null;
}

/** A client_refusal event the page posted (telemetry/RefusalReporter.ts). */
export interface RefusalSeen {
  source: string; code: string; text: string | null; context: string;
  /** Where the player saw it (RefusalReporter REFUSAL_SINKS): 'spew', 'chat' or 'none' (nothing shown). */
  sink?: string;
  /**
   * A roll-up (the event's `first` false): the reporter posts a refusal once when it first happens on the page and its
   * repeats as one count about a minute later (REFUSAL_ROLLUP_MS), so a roll-up lands in whatever step is running then.
   * The EoR and Dark Majesty runs of 2026-10-23 blamed the give step's repeated "can't be given" on the relog step.
   * Its occurrences were judged where they happened (their spew and chat lines, and the first post): never a problem.
   */
  rollup?: boolean;
  /**
   * The GameActionType the client sent within 3 s before a server refusal (the event's `action`, RefusalReporter
   * SERVER_REFUSAL_ACTION_MS): what the server answered. Null or absent when nothing was sent then.
   */
  action?: number | null;
}

/** What the page said since the last drain. */
export interface Signals {
  /** Every chat line (the agent API's `[AC:Chat]` console lines), spew lines included. */
  chat: string[];
  /** Spew lines (GameUI.displayErrorText): the client's own refusals and notices. */
  spew: string[];
  /** Console errors and uncaught page errors (BENIGN_CONSOLE_ERRORS dropped). */
  consoleErrors: string[];
  refusals: RefusalSeen[];
}

export interface PlaythroughDriver {
  /** Enter the world (log in, creating a character if the account has none). */
  enterWorld(): Promise<{ ok: boolean; detail: string }>;
  /** A window.__acAgent surface method. */
  call<T = unknown>(method: string, args?: unknown[], timeoutMs?: number): Promise<T>;
  probe(): Promise<ClientProbe>;
  /** The panel flags (GameUI.getUIState() plus charPanelTab / socialTab), or null outside the world. */
  uiState(): Promise<Record<string, unknown> | null>;
  /** A chat line typed into the chat box's path (acDebug.sendChat): "@" commands as a player types them. */
  chat(text: string): Promise<void>;
  /** Signals since the last drain, without clearing them. */
  peek(): Signals;
  /** Signals since the last drain, cleared. */
  drain(): Signals;
  /**
   * Where the player and some objects are: 'outdoors' (a landscape cell), 'building' (an interior cell with the EnvCell
   * SeenOutside flag: a room on the landscape), 'dungeon' (an interior cell without it), or 'unknown'.
   */
  placeOf(guids: number[]): Promise<{ me: Place; objects: Record<number, Place> }>;
  /**
   * Click a HUD indicator (`#hud-indicator-<id>`) with the real mouse, as a player does. `found` false when the era draws
   * none; `lit` whether it was lit (enabled) when clicked: an unlit indicator ignores the click, as retail's does.
   */
  clickIndicator(id: string): Promise<{ found: boolean; lit: boolean }>;
  /**
   * Of these objects, the NPCs a gift can go to: creatures (ItemType 0x10) that are not players (ObjectDescriptionFlag
   * Player 0x8) and not attackable (Attackable 0x10). A Fletching Forge or a Tusker Shrine Statue is no creature.
   */
  npcCreatures(guids: number[]): Promise<number[]>;
  /** The open vendor window's stock with each item's ItemType (GameUI vendorData), or null when none is open. */
  vendorStock(): Promise<VendorStockRow[] | null>;
  /**
   * What the magic steps pick by: the character's skills with their training (GameUI.agentSkills, the Skills panel's
   * rows) and the spell table's base mana for these spells (SpellTable baseMana: the most a cast costs).
   */
  magicFacts(spellIds: number[]): Promise<MagicFacts>;
  /** Screenshot of the page; the file's path relative to the report dir, or null when none could be taken. */
  screenshot(name: string): Promise<string | null>;
  /** Evaluate a JavaScript expression (source text) in the page and return its JSON value. */
  evaluate<T = unknown>(js: string): Promise<T>;
  /** The real mouse: a left click at a viewport point (CSS px). */
  click(at: { x: number; y: number }): Promise<void>;
  /** The real mouse: press at `from`, move there in steps, release at `to` (Chromium runs the page's HTML5 drag and drop). */
  drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<void>;
  /** The real keyboard: a key (KeyboardEvent.code, e.g. KeyW, Space) down or up. */
  key(code: string, down: boolean): Promise<void>;
  /** Every console line the page logged since the run began, oldest first (the last few thousand). */
  consoleLines(): string[];
  /** The run's browser profile was made for it (no --profile), so browser storage started empty. */
  readonly freshProfile: boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export type Place = 'outdoors' | 'building' | 'dungeon' | 'unknown';

export interface SkillRow { name: string; training: 'untrained' | 'trained' | 'specialized'; buffed?: number }
/** The character's skills (empty when the client can't say) and each asked spell's base mana (absent when unknown). */
export interface MagicFacts { skills: SkillRow[]; mana: Record<number, number> }

export const emptySignals = (): Signals => ({ chat: [], spew: [], consoleErrors: [], refusals: [] });

// ── Eras ────────────────────────────────────────────────────────────────────

export interface PanelSpec {
  id: string;
  title: string;
  /** Keymap actions that open it, first bound one wins (eras bind different ones). */
  actions: string[];
  /** The GameUI.getUIState() flag that says it is showing. */
  flag: string;
  /**
   * The HUD indicator that opens it when no key does (`#hud-indicator-<id>`). The 1999 client's Spells in Effect
   * panel has no command: its keymap's command names (client.exe) are only ten *Panel commands (Inventory, Map,
   * Skills, Attributes, SpellResearch, SpellComponents, Spellbook, Fellowship, Allegiance, Options; DEFAULT_MAP_1999_ROWS
   * binds them), so a 1999 player opened it by clicking the magic indicator, which is lit only while a spell is in effect.
   */
  indicator?: string;
}

export interface EraPlan {
  /** tools/ac-agent/eras.ts key. */
  key: string;
  /** The client's ?era= id, or null for end of retail. */
  id: string | null;
  label: string;
  defaultAccount: string;
  /** A chat command whose Yes / No confirmation the run answers No. */
  confirmCommand: { text: string; why: string };
  panels: PanelSpec[];
  /** World SQL trees (relative to a data root) holding the era's creature weenies, base first then overlays. */
  creatureSql: string[];
  /** The era's world SQL `3-Core` tree (relative to a data root): its vendors (9 WeenieDefaults/SQL/Vendor) and where they stand (6 LandBlockExtendedData). */
  worldCore: string | null;
  /** Towns [name, NS, EW] to walk into when no vendor is in view (1999: towns1999.ts); empty = no such walk. */
  towns: ReadonlyArray<readonly [string, number, number]>;
  /**
   * The server answers a sale that went through with a silent 0xA0 on the sold item. The AC1999 server does: its
   * log shows `[1999-VENDOR] 0x60 SellToVendor` and, about 35 ms later, `[1999-INVFAIL] sent 0xA0 item=<the sold
   * item> error=55`. The 1999 client prints a 0xA0 only for the request it has pending (docs/ac1999-support.md,
   * "0xA0 prints one line"), and the sale's is already answered, so the player sees nothing: the telemetry logs it
   * with sink none. A sale step there expects exactly that one event; anything shown still fails it.
   */
  saleEchoesInventoryFailed: boolean;
  /**
   * The server refuses an item with mana from a vendor that doesn't deal magic items (AgentVendor.buys.magic false): the
   * GDLE family (the AC1999 server's CVendor::GetFilteredItems, `!profile.magic && ITEM_MAX_MANA_INT`, answering
   * "<vendor> doesn't know what to do with that."; ClassicDereth's Vendor.cpp the same). ACE and ClassicACE never check
   * DealMagicalItems (Player_Commerce), so they buy it.
   */
  vendorsRefuseMagicUnlessDealer: boolean;
}

const PANELS: PanelSpec[] = [
  { id: 'inventory', title: 'Inventory', actions: ['Show/Hide Inventory Panel'], flag: 'inventoryVisible' },
  { id: 'attributes', title: 'Character (attributes)', actions: ['Show/Hide Attributes Page', 'Show/Hide Character Detail Panel'], flag: 'charPanelVisible' },
  { id: 'skills', title: 'Skills', actions: ['Show/Hide Skills Page'], flag: 'charPanelVisible' },
  { id: 'spellbook', title: 'Spellbook', actions: ['Show/Hide Spellbook Page', 'Show/Hide Spell Management Panel'], flag: 'magicVisible' },
  { id: 'components', title: 'Spell components', actions: ['Show/Hide Spell Components Page'], flag: 'magicVisible' },
  { id: 'map', title: 'Map', actions: ['Show/Hide Map Page', 'Show/Hide World Panel'], flag: 'mapPanelVisible' },
  { id: 'options', title: 'Options', actions: ['Show/Hide Options Panel'], flag: 'optionsPanelVisible' },
  { id: 'fellowship', title: 'Social / fellowship', actions: ['Show/Hide Fellowship Page', 'Show/Hide Social Panel'], flag: 'socialPanelVisible' },
];
/** After cast-self, so a 1999 run has a spell in effect and the indicator that opens it is lit. */
const EFFECTS_PANEL: PanelSpec = { id: 'effects', title: 'Effects (spells in effect)', actions: ['Show/Hide Positive Magic Panel'], flag: 'positiveEffectsVisible', indicator: 'effects-beneficial' };
const CREATE_SPELL: PanelSpec = { id: 'create-spell', title: 'Create spell (spell research)', actions: ['Show/Hide Spell Research Page'], flag: 'magicVisible' };

const EOR_CREATURES = ['world-db-raw/ACE-World-16PY/Database/3-Core/9 WeenieDefaults/SQL', 'world-db-raw/ACE-World-16PY-Patches/Database/Patches/9 WeenieDefaults'];

export const ERA_PLANS: Record<string, EraPlan> = {
  'ac1999-retail': {
    key: 'ac1999-retail', id: 'ac1999-retail', label: 'Retail November 1999 (AC1999 server)', defaultAccount: 'ptrun99',
    // Commands1999.ts doLifestone: 1999's @lifestone kills the character after a Yes / No (LIFESTONE_CONFIRM_1999).
    confirmCommand: { text: '@lifestone', why: "1999's @lifestone asks \"Do you really want to kill your character?\"" },
    // The Create Spell page exists only in 1999 (docs/ac1999-support.md, Spell Research panel).
    panels: [...PANELS.slice(0, 5), CREATE_SPELL, ...PANELS.slice(5)],
    creatureSql: ['reference/ac1999/Server/Database/AC1999-World/3-Core/9 WeenieDefaults/SQL'],
    worldCore: 'reference/ac1999/Server/Database/AC1999-World/3-Core',
    towns: AC1999_TOWN_ROWS,
    saleEchoesInventoryFailed: true,
    vendorsRefuseMagicUnlessDealer: true,
  },
  eor: {
    key: 'eor', id: null, label: 'End of retail (local ACE)', defaultAccount: 'testacjs3',
    // End of retail's @lifestone teleports at once (DoLifestone @ 0056fc70); its @die asks first (DoDie, DIE_DIALOG_TEXT).
    confirmCommand: { text: '@die', why: "end of retail's @lifestone recalls with no question; its @die asks first" },
    panels: PANELS,
    creatureSql: EOR_CREATURES,
    worldCore: 'world-db-raw/ACE-World-16PY/Database/3-Core',
    towns: [],
    saleEchoesInventoryFailed: false,
    vendorsRefuseMagicUnlessDealer: false,
  },
  'classicace-customdm': {
    key: 'classicace-customdm', id: 'classicace-customdm', label: 'Dark Majesty (ClassicACE CustomDM)', defaultAccount: 'agentapp99dm',
    confirmCommand: { text: '@die', why: 'the Dark Majesty client is end of retail\'s: @die asks first' },
    panels: PANELS,
    // Its world is in the classicace-db container, not in SQL files: the name rules alone pick the prey.
    creatureSql: [],
    worldCore: null,
    towns: [],
    saleEchoesInventoryFailed: false,
    vendorsRefuseMagicUnlessDealer: false,
  },
};

export function eraPlan(key: string | undefined): EraPlan {
  const k = !key || key === 'end-of-retail' ? 'eor' : key === '1999' || key === 'ac1999' ? 'ac1999-retail' : key === 'dm' ? 'classicace-customdm' : key;
  const p = ERA_PLANS[k];
  if (!p) throw new Error(`unknown era "${key}" (have: ${Object.keys(ERA_PLANS).join(', ')})`);
  return p;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface PlaythroughArgs {
  base: string;
  bridge: string;
  era: EraPlan;
  account: string;
  password: string;
  /** The name for a new character (an account with characters enters its own). */
  character: string;
  /** Extra page parameters (e.g. datSet=…). */
  query: string;
  out: string | null;
  gpu: boolean;
  headed: boolean;
  /** Only these step ids (comma list), for a quick re-run of one flow. */
  only: string[] | null;
  /** A data root (a checkout holding reference/ and world-db-raw/) to read the era's creature SQL from first. */
  dataRoot: string | null;
  /** A local Chrome profile directory to reuse (kept: a warm DAT cache), instead of a temporary one. */
  profile: string | null;
  /**
   * --admin: an admin-prep step after entering the world (ADMIN_PREP_COMMANDS typed into the chat box, then the magic
   * steps' schools trained with skill credits). Off by default: it needs an admin test account.
   */
  admin: boolean;
  /** --keep-spawned: the regression steps leave what they spawned (otherwise each drops it before it ends). */
  keepSpawned: boolean;
  /** --list: print the era's step ids and titles, run nothing. */
  list: boolean;
}

export function parsePlaythroughArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, random: () => number = Math.random): PlaythroughArgs {
  const get = (k: string): string | undefined => {
    const eq = argv.find((a) => a.startsWith(`--${k}=`));
    if (eq) return eq.slice(k.length + 3);
    const i = argv.indexOf(`--${k}`);
    return i > -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
  };
  const era = eraPlan(get('era') ?? 'ac1999-retail');
  const account = get('account') ?? era.defaultAccount;
  const letters = Array.from({ length: 5 }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join('');
  let base = get('base') ?? env.AC_BASE ?? 'http://localhost:3000/';
  if (!/\/$/.test(base) && !base.includes('?')) base += '/';
  return {
    base,
    bridge: get('bridge') ?? env.AC_BRIDGE ?? 'ws://localhost:9090',
    era,
    account,
    password: get('password') ?? account,
    character: get('character') ?? `Firsthour ${letters[0].toUpperCase()}${letters.slice(1)}`,
    query: get('query') ?? env.AC_EXTRA_QUERY ?? '',
    out: get('out') ?? null,
    gpu: !argv.includes('--swiftshader'),
    headed: argv.includes('--headed'),
    only: get('only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null,
    dataRoot: get('data-root') ?? null,
    profile: get('profile') ?? null,
    admin: argv.includes('--admin'),
    keepSpawned: argv.includes('--keep-spawned'),
    list: argv.includes('--list'),
  };
}

/** The game URL: autologin on the dev server (config/urlOverrides.ts), the agent API on. */
export function playthroughUrl(a: Pick<PlaythroughArgs, 'base' | 'bridge' | 'era' | 'account' | 'password' | 'query'>): string {
  const sep = a.base.includes('?') ? '&' : '?';
  return `${a.base}${sep}ace&agent&bridge=${a.bridge}&account=${encodeURIComponent(a.account)}&password=${encodeURIComponent(a.password)}`
    + `${a.era.id ? `&era=${a.era.id}` : ''}${a.query ? `&${a.query.replace(/^[?&]/, '')}` : ''}`;
}

// ── Health ──────────────────────────────────────────────────────────────────

/** The one refusal no step may produce: the pending-request lock (webac#12). */
export const ONE_ITEM_AT_A_TIME = /one item at a time/i;

/** Console errors that are not the client's: the browser's own fetches. */
export const BENIGN_CONSOLE_ERRORS: readonly RegExp[] = [
  /favicon\.ico/i,
  // Telemetry posts to the bridge's HTTP side (TelemetryOutbox, no-cors); a bridge without it is not a client fault.
  /\/client-preworld|\/__webac\/report/,
];

export function isBenignConsoleError(text: string): boolean {
  return BENIGN_CONSOLE_ERRORS.some((re) => re.test(text));
}

/**
 * Problems with the client after a step; `allow` lists the refusals that step expects (by text), `allowRefusal`
 * the client_refusal events it expects (by code, context and sink). Empty = healthy.
 */
export function assessHealth(probe: ClientProbe, s: Signals, allow: readonly RegExp[] = [], allowRefusal?: (r: RefusalSeen) => boolean): string[] {
  const out: string[] = [];
  const allowed = (t: string): boolean => allow.some((re) => re.test(t));
  if (probe.dead) out.push('the player is dead');
  if (probe.inventoryRequest !== null && probe.inventoryRequest !== undefined) out.push(`an inventory request is still pending: ${JSON.stringify(probe.inventoryRequest)}`);
  if (probe.busy > 0) out.push(`the busy cursor count is ${probe.busy}, not 0`);
  const oneItem = [...new Set([...s.spew, ...s.chat].filter((l) => ONE_ITEM_AT_A_TIME.test(l)))];
  for (const l of oneItem) out.push(`"${l}"`);
  const spew = new Set(s.spew);
  // A server refusal the step expects (allowRefusal) shown in the spew box clears its own spew line, one line per
  // refusal posted (its first post: the telemetry's roll-ups are not counted, so a repeat stays a problem).
  const answered = new Map<string, number>();
  for (const r of s.refusals) {
    if (r.source !== 'server' || r.sink !== 'spew' || r.rollup || !r.text || !allowRefusal?.(r)) continue;
    answered.set(r.text, (answered.get(r.text) ?? 0) + 1);
  }
  for (const l of s.spew) {
    // Notices are not refusals: the client's own notice list and each use's status line ("Approaching %s",
    // "Using the %s"), both from the client's literal tables (RefusalReporter.isSpewNotice, UseObject.ts).
    if (ONE_ITEM_AT_A_TIME.test(l) || isSpewNotice(l) || allowed(l)) continue;
    const left = answered.get(l) ?? 0;
    if (left > 0) { answered.set(l, left - 1); continue; }
    out.push(`unexpected refusal (spew): "${l}"`);
  }
  for (const l of s.chat) {
    // Spew lines reach the chat too (displayErrorText → addSystemMessage): judged above.
    if (spew.has(l) || ONE_ITEM_AT_A_TIME.test(l) || allowed(l) || !REFUSAL_TEXT.test(l)) continue;
    out.push(`unexpected refusal (chat): "${l}"`);
  }
  for (const r of s.refusals) {
    // The client's own spew refusals are judged by their full text above; the telemetry adds the server's codes,
    // silent ones included.
    if (r.source === 'client' && r.context === 'spew') continue;
    if (r.rollup) continue;
    // A server notice sent as a WeenieError (ACE's "Turbine Chat is enabled." at every login): RefusalReporter.NOT_REFUSAL_CODES.
    const num = /^we:0x([0-9a-f]+)$/i.exec(r.code);
    if (num && isNoticeCode(r.context, parseInt(num[1], 16))) continue;
    const t = `${r.code} ${r.context} ${r.text ?? ''}`;
    if (allowed(r.text ?? '') || allowed(t) || allowRefusal?.(r)) continue;
    out.push(`client_refusal ${r.code} (${r.context}${r.sink ? `, shown: ${r.sink}` : ''})${r.text ? `: "${r.text}"` : ' (no text shown)'}`);
  }
  for (const e of s.consoleErrors) if (!isBenignConsoleError(e)) out.push(`console error: ${e.slice(0, 300)}`);
  return out;
}

// ── Steps and the run ───────────────────────────────────────────────────────

export type StepStatus = 'ok' | 'skipped' | 'fail';

export interface StepOutcome {
  status: StepStatus;
  detail: string;
  screenshots?: string[];
  /** Refusals this step expects (an NPC turning down a gift, a fizzle): not counted against the client. */
  allow?: RegExp[];
  /** client_refusal events this step expects (the 1999 server's silent 0xA0 after a sale). */
  allowRefusal?: (r: RefusalSeen) => boolean;
}

export interface StepRecord {
  id: string;
  title: string;
  status: StepStatus;
  detail: string;
  problems: string[];
  screenshots: string[];
  ms: number;
  /** Signals the step produced, for the report's detail. */
  signals: Signals;
  /** What the step expected, kept to judge signals that arrive after it ended. */
  allow?: RegExp[];
  allowRefusal?: (r: RefusalSeen) => boolean;
}

/** Shared between steps: what an earlier step found for a later one. */
export interface RunState {
  character: string | null;
  vendor: { guid: number; name: string } | null;
  bought: { guid: number; name: string } | null;
  /** `spawned`: the --admin prey (a @createliveops creature), not a natural one. */
  /**
   * `emptySeen`: a loot answer that found the corpse empty (loot-walk-away's "Corpse of X is empty"): ACE rots an empty
   * corpse 15 s on (Corpse.EmptyDecayTime, WorldObject_Decay), so loot-rest may find it gone.
   */
  kill: { name: string; guid: number; corpse: number | null; spawned?: boolean; emptySeen?: string } | null;
  caster: { guid: number; name: string } | null;
  /** The caster the kill step took off to fight with a weapon or bare hands (the magic-mode step wields it again). */
  unwielded: { guid: number; name: string } | null;
  /** Why the supplies step bought no item of a kind (kit, food, caster, scroll): said by the step that then skips. */
  supplies: Partial<Record<SupplyKind, string>>;
}

export interface StepContext {
  driver: PlaythroughDriver;
  era: EraPlan;
  facts: CreatureFacts | null;
  /** The era's vendor spawns from its world data (loadVendorSpots), or null. */
  vendorSpots?: VendorSpot[] | null;
  /** What each NPC accepts as a gift, from the era's world data (loadGiveTables), or null. */
  giveTables?: GiveTables | null;
  state: RunState;
  log: (msg: string) => void;
  /**
   * What earlier runs on this server + account acquired (bought, looted, kept spawns), remembered across runs
   * (playthrough-regressions fileLedger): the pack-space step drops these first when the pack is short. None: not kept.
   */
  acquired?: AcquiredLedger;
  /**
   * --admin (an admin test account): a step may spawn what the persistent character lacks with the era's admin
   * commands (adminSpawn) instead of skipping: something the vendor buys, a weak creature to kill.
   */
  admin?: boolean;
}

/** One thing a play-through acquired, by its guid and weenie class (both must match before it is dropped). */
export interface AcquiredEntry { guid: number; wcid: number; name: string }
export interface AcquiredLedger { load(): AcquiredEntry[]; save(entries: AcquiredEntry[]): void }

export interface Step {
  id: string;
  title: string;
  run(ctx: StepContext): Promise<StepOutcome>;
  timeoutMs?: number;
  /** Abort the run when this step doesn't pass (entering the world). */
  required?: boolean;
  /**
   * Runs with --only too: always (true), or when one of these step ids is picked (the --admin prep, for the magic
   * steps that need its components and wand).
   */
  withOnly?: boolean | readonly string[];
  /**
   * Runs only when --only names it, never in a whole play-through: it changes the character for good (death-respawn's
   * vitae and dropped items), so the live gate plays it as a run of its own on an account of its own.
   */
  ownRun?: boolean;
}

export const ok = (detail: string, extra: Partial<StepOutcome> = {}): StepOutcome => ({ status: 'ok', detail, ...extra });
export const skip = (detail: string, extra: Partial<StepOutcome> = {}): StepOutcome => ({ status: 'skipped', detail, ...extra });
export const fail = (detail: string, extra: Partial<StepOutcome> = {}): StepOutcome => ({ status: 'fail', detail, ...extra });

/** Wait for the client to finish a step: no request pending and the busy count down, or `ms` gone. */
export async function settle(driver: PlaythroughDriver, ms: number): Promise<ClientProbe> {
  const end = driver.now() + ms;
  let p = await driver.probe();
  while ((p.inventoryRequest != null || p.busy > 0) && !p.dead && driver.now() < end) {
    await driver.sleep(500);
    p = await driver.probe();
  }
  return p;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms); })])
    .finally(() => clearTimeout(timer));
};

export interface RunOptions {
  /** How long a step's request / busy count may take to clear (default 10 s). */
  settleMs?: number;
  /** How long after settling to wait for the step's last telemetry post (default 750 ms). */
  graceMs?: number;
  /** Default step timeout (default 180 s). */
  stepTimeoutMs?: number;
  log?: (msg: string) => void;
}

export interface RunResult { records: StepRecord[]; aborted: string | null }

/** Below this share of its health the gate character is made safe before the next step. */
export const STEP_SAFE_BELOW = 0.75;

/**
 * --admin on the ACE servers, before a step: a character already hurt has what attacks it killed and is healed
 * (LedgeEra.safety). The persistent ClassicACE character (30 health) was killed by
 * Holtburg's chickens in four gate runs, twice in its first step after login (3287fc567270, 7301437c7cf5,
 * be16de8c3353, 4b898686e65d), its admin-home heal having never worked there. A step's own fight is untouched. AC1999 is left alone: not seen, and its
 * `@attackable off` stays set. Null when nothing was sent.
 */
export async function makeSafe(ctx: StepContext): Promise<string | null> {
  if (!ctx.admin || ctx.era.key === 'ac1999-retail') return null;
  const safety = LEDGE_ERAS[ctx.era.key]?.safety;
  if (!safety) return null;
  const p = await ctx.driver.probe();
  if (p.screen !== 'world' || p.dead || p.health === null || p.health >= STEP_SAFE_BELOW) return null;
  const cmds = safety(null);
  for (const c of cmds) { await ctx.driver.chat(c); await ctx.driver.sleep(700); }
  return `health ${Math.round(p.health * 100)}% before this step: ${cmds.join(', ')}`;
}

/** Run the steps in order, checking the client's health after each. A death or a failed required step ends the run. */
export async function runPlaythrough(steps: Step[], ctx: StepContext, opts: RunOptions = {}): Promise<RunResult> {
  const { driver } = ctx;
  const log = opts.log ?? ctx.log;
  const records: StepRecord[] = [];
  let aborted: string | null = null;
  driver.drain();
  /** What arrived after a step's drain and before the next step began is that step's (a slow telemetry post). */
  const attributeLate = (): void => {
    const late = driver.drain();
    const last = records[records.length - 1];
    if (!last || !(late.chat.length + late.spew.length + late.consoleErrors.length + late.refusals.length)) return;
    for (const k of ['chat', 'spew', 'consoleErrors', 'refusals'] as const) (last.signals[k] as unknown[]).push(...late[k]);
    const more = assessHealth({ screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: null, character: null }, late, last.allow, last.allowRefusal);
    if (more.length) { last.problems.push(...more.map((p) => `${p} (arrived after the step ended)`)); last.status = 'fail'; }
  };
  for (const step of steps) {
    attributeLate();
    const t0 = driver.now();
    log(`── ${step.id}: ${step.title}`);
    const safe = await makeSafe(ctx).catch((e: Error) => `could not make the character safe: ${e.message}`);
    if (safe) { log(`   ${safe}`); driver.drain(); }
    let outcome: StepOutcome;
    try {
      outcome = await withTimeout(step.run(ctx), step.timeoutMs ?? opts.stepTimeoutMs ?? 180_000, step.id);
    } catch (e) {
      outcome = fail(`threw: ${String((e as Error)?.message ?? e).slice(0, 500)}`);
    }
    let probe: ClientProbe;
    try { probe = await settle(driver, opts.settleMs ?? 10_000); } catch (e) {
      probe = { screen: 'unknown', inventoryRequest: null, busy: 0, dead: false, health: null, character: null };
      outcome = fail(`${outcome.detail}; and the client could not be read afterwards: ${String((e as Error)?.message ?? e)}`);
    }
    // A moment for the step's last telemetry post to arrive (the page posts each refusal as it happens).
    await driver.sleep(opts.graceMs ?? 750);
    const signals = driver.drain();
    const problems = assessHealth(probe, signals, outcome.allow ?? [], outcome.allowRefusal);
    const status: StepStatus = outcome.status === 'fail' || problems.length ? 'fail' : outcome.status;
    const rec: StepRecord = { id: step.id, title: step.title, status, detail: outcome.detail, problems, screenshots: outcome.screenshots ?? [], ms: driver.now() - t0, signals, allow: outcome.allow ?? [], allowRefusal: outcome.allowRefusal };
    records.push(rec);
    log(`   ${status}${status === 'ok' ? '' : `: ${outcome.detail}`}${problems.length ? `\n   problems: ${problems.join('; ')}` : ''}`);
    if (probe.dead) { aborted = `the player died during "${step.id}"`; break; }
    if (step.required && status !== 'ok') { aborted = `"${step.id}" did not pass, so nothing after it can run`; break; }
  }
  attributeLate();
  return { records, aborted };
}

// ── Report ──────────────────────────────────────────────────────────────────

export function statusLabel(r: Pick<StepRecord, 'status' | 'detail' | 'problems'>): string {
  if (r.status === 'ok') return 'ok';
  if (r.status === 'skipped') return `skipped (${r.detail})`;
  return `FAIL (${[r.detail, ...r.problems].filter(Boolean).join('; ')})`;
}

export function exitCode(res: RunResult): number {
  return res.aborted || res.records.some((r) => r.status === 'fail') ? 1 : 0;
}

const mdCell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderReport(res: RunResult, meta: { era: EraPlan; url: string; account: string; character: string | null; started: Date; finished: Date; planned?: Array<Pick<Step, 'id' | 'title'>> }): string {
  const n = (s: StepStatus): number => res.records.filter((r) => r.status === s).length;
  const lines: string[] = [
    `# First-hour play-through: ${meta.era.label}`,
    '',
    `- Started ${meta.started.toISOString()}, finished ${meta.finished.toISOString()} (${Math.round((meta.finished.getTime() - meta.started.getTime()) / 1000)} s)`,
    `- Era \`${meta.era.key}\`, account \`${meta.account}\`, character ${meta.character ? `"${meta.character}"` : '(none entered)'}`,
    `- Page: \`${meta.url.replace(/password=[^&]*/, 'password=***')}\``,
    `- Result: **${exitCode(res) ? 'FAIL' : 'PASS'}**: ${n('ok')} ok, ${n('skipped')} skipped, ${n('fail')} failed${res.aborted ? `; ABORTED: ${res.aborted}` : ''}`,
    '',
    '| # | step | result | time |',
    '|---|---|---|---|',
    ...res.records.map((r, i) => `| ${i + 1} | ${mdCell(r.title)} (\`${r.id}\`) | ${mdCell(statusLabel(r))} | ${(r.ms / 1000).toFixed(1)} s |`),
  ];
  // The era's steps this run left out (--only, or an abort): listed so a report never hides a step by omission.
  const notRun = (meta.planned ?? []).filter((p) => !res.records.some((r) => r.id === p.id));
  if (notRun.length) lines.push('', `Not run this time (${res.aborted ? 'the run was aborted' : '--only'}): ${notRun.map((p) => `\`${p.id}\``).join(', ')}`);
  lines.push('', '## Steps');
  for (const r of res.records) {
    lines.push('', `### ${r.title} (\`${r.id}\`): ${r.status === 'fail' ? 'FAIL' : r.status}`, '', r.detail || '(no detail)');
    if (r.problems.length) lines.push('', 'Health problems:', ...r.problems.map((p) => `- ${p}`));
    const s = r.signals;
    const shown = [...new Set([...s.spew.map((l) => `spew: ${l}`), ...s.chat.filter((l) => !s.spew.includes(l)).map((l) => `chat: ${l}`)])];
    if (shown.length) lines.push('', '<details><summary>chat and spew lines</summary>', '', '```', ...shown.slice(0, 80), ...(shown.length > 80 ? [`… ${shown.length - 80} more`] : []), '```', '</details>');
    if (s.refusals.length) lines.push('', 'client_refusal events:', ...s.refusals.map((x) => `- ${x.source} ${x.code} (${x.context})${x.text ? `: ${x.text}` : ''}`));
    for (const p of r.screenshots) lines.push('', `![${r.id}](${p})`);
  }
  return `${lines.join('\n')}\n`;
}

// ── Creatures: what is safe to fight ────────────────────────────────────────

/** A creature's danger, from its era's world data. */
export interface CreatureFact {
  name: string;
  level: number;
  maxHealth: number;
  /** It has a spell book (the Red Phyntos Wasp's Frost Bolt I, a level 3 that killed a test character near Samsur). */
  casts: boolean;
  /** Its hardest body-part hit, damage + variance (weenie_properties_body_part d_Val × (1 + d_Var)). */
  maxHit: number;
  /** It is made holding a weapon (create list Wield 2 / WieldTreasure 10): its hits are the weapon's, not its body's. */
  armed: boolean;
  /** Merged: every weenie of this name (the fact itself holds the worst of each), to match one by the level the server sent. */
  variants?: CreatureFact[];
}
export type CreatureFacts = Map<string, CreatureFact>;

/** What may be fought by a fresh character with no help: no spells, low level, little health, small hits. */
export const PREY_LIMITS = { maxLevel: 6, maxHealth: 60, maxHit: 8 } as const;

/** Never fought, whatever the data says: kinds that cast, swarm or hit far above their level for a new character. */
export const NEVER_PREY = /phyntos wasp|bandit|thug|brigand|highwayman|assassin|olthoi|lugian|tusker|mattekar|virindi|golem|shadow|skeleton|zombie|undead|banderling|gromnie|reedshark|sclavus|knath|monouga|wisp|elemental|mosswart (shaman|chief)|drudge (sneak|lurker|ravener|robber|slinker|prowler|charger)/i;

/** With no world data for the era: only these, and only at a known low level. */
export const FALLBACK_PREY = /\b(rabbit|grey rat|russet rat|brown rat|drudge skulker|gnawer shreth|mosswart creeper)\b/i;

/** One creature weenie's SQL (ACE layout) → its danger facts, or null when it isn't an attackable creature. */
export function parseCreatureDanger(text: string): CreatureFact | null {
  const ints = new Map(rowsOf(text, 'weenie_properties_int').map((r) => [Number(r[1]), Number(r[2])]));
  if (((ints.get(1) ?? 0) & 0x10) === 0) return null;
  const bools = new Map(rowsOf(text, 'weenie_properties_bool').map((r) => [Number(r[1]), r[2]]));
  if (/^false$/i.test(bools.get(19) ?? '')) return null; // Attackable = False: an NPC
  const name = /\(\d+, *1, *'((?:[^'\\]|\\.|'')*)'\)/.exec(/INSERT INTO `weenie_properties_string`[\s\S]*?;\s*(?:\n|$)/.exec(text)?.[0] ?? '')?.[1]?.replace(/\\'|''/g, "'");
  if (!name) return null;
  const hp = rowsOf(text, 'weenie_properties_attribute_2nd').find((r) => Number(r[1]) === 1);
  const endurance = Number(rowsOf(text, 'weenie_properties_attribute').find((r) => Number(r[1]) === 2)?.[2] ?? 0);
  const maxHealth = hp && Number(hp[5]) > 0 ? Number(hp[5]) : (hp ? Number(hp[2]) : 0) + Math.round(endurance / 2);
  const maxHit = Math.max(0, ...rowsOf(text, 'weenie_properties_body_part').map((r) => Number(r[3]) * (1 + (Number(r[4]) || 0))).filter(Number.isFinite));
  const armed = rowsOf(text, 'weenie_properties_create_list').some((r) => Number(r[1]) === 2 || Number(r[1]) === 10);
  return { name, level: ints.get(25) ?? 0, maxHealth, casts: rowsOf(text, 'weenie_properties_spell_book').length > 0, maxHit: Math.round(maxHit * 10) / 10, armed };
}

/** Merge same-named creatures: the worst of each danger, with every weenie kept as a variant. */
export function mergeCreatureFacts(all: CreatureFact[]): CreatureFacts {
  const m: CreatureFacts = new Map();
  for (const c of all) {
    const k = c.name.toLowerCase();
    const was = m.get(k);
    const variants = [...(was?.variants ?? []), { ...c, variants: undefined }];
    m.set(k, was
      ? { name: was.name, level: Math.max(was.level, c.level), maxHealth: Math.max(was.maxHealth, c.maxHealth), casts: was.casts || c.casts, maxHit: Math.max(was.maxHit, c.maxHit), armed: was.armed || c.armed, variants }
      : { ...c, variants });
  }
  return m;
}

/**
 * The facts to judge a creature by: the weenies of its name at the level the server sent (the worst of them),
 * else the worst of every weenie of that name. Drudge Skulkers run level 2 to 8 in end of retail: the level-2
 * one by Holtburg is judged as level 2, an unknown-level one as level 8.
 */
export function factFor(f: CreatureFact, level: number | undefined): CreatureFact {
  const same = level === undefined ? [] : (f.variants ?? []).filter((v) => v.level === level);
  if (!same.length) return f;
  return same.reduce((a, b) => ({ name: a.name, level: a.level, maxHealth: Math.max(a.maxHealth, b.maxHealth), casts: a.casts || b.casts, maxHit: Math.max(a.maxHit, b.maxHit), armed: a.armed || b.armed }));
}

/** The era's creature facts from its world SQL under the first data root that has it; null when none does. */
export function loadCreatureFacts(era: EraPlan, roots: string[]): { facts: CreatureFacts; from: string } | null {
  if (!era.creatureSql.length) return null;
  for (const root of roots) {
    const trees = era.creatureSql.map((d) => join(root, d));
    if (!existsSync(trees[0])) continue;
    const files = overlayFiles(trees.map((t) => [...sqlFiles(join(t, 'Creature')), ...sqlFiles(join(t, 'Cow'))]));
    const facts = mergeCreatureFacts(files.flatMap((f) => { const c = parseCreatureDanger(readFileSync(f, 'utf8')); return c ? [c] : []; }));
    if (facts.size) return { facts, from: trees[0] };
  }
  return null;
}

/**
 * A creature this frail dies to the first blow that lands, so it gets few swings in: it may hit up to
 * FRAGILE_MAX_HIT instead of PREY_LIMITS.maxHit. The chickens by Holtburg (3 health, or a Chick's 1, hitting up to
 * 10.5: body part damage 7 x (1 + 0.5 variance)) were passed over by the flat limit, and a bare-handed level-1
 * character killed a Chick live in Dark Majesty (2026-12-02).
 */
export const FRAGILE_MAX_HEALTH = 5;
export const FRAGILE_MAX_HIT = 12;

/** A creature's facts against PREY_LIMITS (FRAGILE_* for the frailest). */
export function judgeFact(f: Pick<CreatureFact, 'level' | 'maxHealth' | 'maxHit' | 'casts' | 'armed'>, source: string): { ok: boolean; why: string } {
  if (f.casts) return { ok: false, why: 'casts spells' };
  if (f.armed) return { ok: false, why: 'wields a weapon' };
  if (f.level > PREY_LIMITS.maxLevel) return { ok: false, why: `level ${f.level}` };
  if (f.maxHealth > PREY_LIMITS.maxHealth) return { ok: false, why: `${f.maxHealth} health` };
  const hitLimit = f.maxHealth <= FRAGILE_MAX_HEALTH ? FRAGILE_MAX_HIT : PREY_LIMITS.maxHit;
  if (f.maxHit > hitLimit) return { ok: false, why: `hits up to ${f.maxHit}` };
  return { ok: true, why: `level ${f.level}, ${f.maxHealth} health, hits up to ${f.maxHit}, no spells (${source})` };
}

/**
 * For an era whose world is not in SQL files (ClassicACE CustomDM: the classicace-db container), the facts of the
 * creatures by Holtburg, read from its ace_world_customdm (weenie_properties_int 25 level, attribute_2nd 1 health,
 * max body_part d_Val x (1 + d_Var), no spell_book, no wielded create_list rows), 2026-12-02. The live server sends no
 * level for some of them ("Black Rabbit: level unknown"), so these stand in for it.
 */
export const NO_DATA_FACTS: Record<string, Pick<CreatureFact, 'level' | 'maxHealth' | 'maxHit' | 'casts' | 'armed'>> = {
  'black rabbit': { level: 1, maxHealth: 5, maxHit: 7, casts: false, armed: false }, // 2566
  'brown rabbit': { level: 1, maxHealth: 5, maxHit: 7, casts: false, armed: false }, // 2567
  chick: { level: 1, maxHealth: 1, maxHit: 10.5, casts: false, armed: false }, // 26676
  chicken: { level: 1, maxHealth: 3, maxHit: 10.5, casts: false, armed: false }, // 24937
};

/** Whether a creature may be fought, and why not. */
export function preyVerdict(o: Pick<AgentObject, 'name' | 'level'>, facts: CreatureFacts | null): { ok: boolean; why: string } {
  if (NEVER_PREY.test(o.name)) return { ok: false, why: 'a kind never fought here' };
  const all = facts?.get(o.name.toLowerCase());
  if (facts && all) return judgeFact(factFor(all, o.level), 'world data');
  if (facts) return { ok: false, why: 'not in the era\'s world data' };
  const known = NO_DATA_FACTS[o.name.toLowerCase()];
  if (known) {
    // The server's level wins when it sent one (a same-named creature elsewhere can be stronger).
    if (o.level !== undefined && o.level > PREY_LIMITS.maxLevel) return { ok: false, why: `level ${o.level}` };
    return judgeFact(known, 'ClassicACE CustomDM world DB');
  }
  if (!FALLBACK_PREY.test(o.name)) return { ok: false, why: 'not on the no-data allow list' };
  if (o.level === undefined || o.level > PREY_LIMITS.maxLevel) return { ok: false, why: o.level === undefined ? 'level unknown' : `level ${o.level}` };
  return { ok: true, why: `level ${o.level}, on the no-data allow list` };
}

/**
 * Whether a creature `dz` metres up or down and `dist` metres off can be walked to. Indoors: the same floor (AgentApi
 * FLOOR_APART_M, 2.5 m: another floor is another room's way round). Outdoors: hills are fine (the 1999 run passed over
 * every rabbit on the gentle dunes near Samsur, 8 to 26 m up or down at 60+ m), a cliff is not: the average grade from
 * here to there at most PREY_MAX_GRADE, well under the steepest ground a body walks up (FloorZ 0.664, a 1.13 grade),
 * plus a few metres for a creature standing on a rock right beside you.
 */
export function preyReachable(dz: number, dist: number, sameFloorOnly: boolean): boolean {
  if (sameFloorOnly) return Math.abs(dz) < PREY_FLOOR_APART_M;
  return Math.abs(dz) <= PREY_MAX_GRADE * dist + 3;
}
export const PREY_FLOOR_APART_M = 2.5;
export const PREY_MAX_GRADE = 0.7;

/**
 * Whether the floor rule applies between the player and a creature: the player in a dungeon, or the creature in an
 * interior cell (a building's room or a dungeon). A player in a building's room fighting a creature on the landscape
 * walks out of the door: the grade rule (run 2 of 2026-10-23 started in a Holtburg shop, 0xA9B00111, and the flat
 * "indoors" rule passed over every rabbit outside).
 */
export function sameFloorOnly(me: Place, creature: Place): boolean {
  return me === 'dungeon' || creature === 'building' || creature === 'dungeon';
}

/** The nearest creature that may be fought (within reach, walkable to), with every refusal said. */
export function pickPrey(nearby: AgentObject[], facts: CreatureFacts | null, opts: { maxDist?: number; sameFloor?: (o: AgentObject) => boolean; exclude?: number[] } = {}): { prey: AgentObject | null; why: string; rejected: string[] } {
  const maxDist = opts.maxDist ?? 150;
  const rejected: string[] = [];
  const sorted = nearby.filter((o) => o.kind === 'monster').sort((a, b) => a.dist - b.dist);
  for (const o of sorted) {
    if (opts.exclude?.includes(o.guid)) continue;
    if (o.health !== undefined && o.health <= 0) continue;
    if (o.dist > maxDist) { rejected.push(`${o.name} (${o.dist.toFixed(0)} m off)`); continue; }
    const floor = opts.sameFloor?.(o) ?? false;
    if (!preyReachable(o.dz, o.dist, floor)) { rejected.push(`${o.name} (${o.dz.toFixed(0)} m ${o.dz > 0 ? 'up' : 'down'} at ${o.dist.toFixed(0)} m${floor ? ': another floor' : ': a cliff'})`); continue; }
    const v = preyVerdict(o, facts);
    if (!v.ok) { rejected.push(`${o.name}: ${v.why}`); continue; }
    return { prey: o, why: v.why, rejected };
  }
  return { prey: null, why: '', rejected };
}

/** "40m S": a walk_to offset away from a bearing. */
export function awayFrom(bearing: number, metres: number): string {
  return `${metres}m ${compassPoint(bearing + 180)}`;
}

/** A vendor's spawn in the era's world data: its name, cell and global position (metres, landblock × 192 + local). */
export interface VendorSpot { name: string; wcid: number; cell: number; x: number; y: number; general?: boolean }

/**
 * A general goods vendor, by its name or its weenie class name: a Shopkeeper, Grocer, Provisioner, Peddler or Trader
 * buys most kinds (the 1999 Hudriffa is `holtburgsouthoutpostshopkeep`). The EoR run of 2026-10-23 sold to Ladim the
 * Bowyer, who buys none of a Quarrel, Cabbage or Torch, and sold the supplies none.
 */
export const GENERAL_VENDOR = /shop ?keep|grocer|general|provision|peddler|trader|merchant|outfitter|supplies|store/i;

/** Vendor weenie class ids → names, from the file names under `9 WeenieDefaults/SQL/Vendor` ("04433 Hudriffa.sql"). */
export function vendorWeenies(files: string[]): Map<number, string> {
  const m = new Map<number, string>();
  for (const f of files) {
    const r = /^(\d+) (.+)\.sql$/.exec(f.slice(f.lastIndexOf('/') + 1));
    if (r) m.set(Number(r[1]), r[2]);
  }
  return m;
}

/** The vendor spawns in one landblock's instance SQL (ACE layout: `VALUES (guid, wcid, cell, x, y, z, …)`). */
export function vendorSpotsIn(sql: string, vendors: Map<number, string>): VendorSpot[] {
  const out: VendorSpot[] = [];
  for (const m of sql.matchAll(/VALUES \(0x[0-9A-Fa-f]+,\s*(\d+),\s*0x([0-9A-Fa-f]{8}),\s*([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)/g)) {
    const wcid = Number(m[1]);
    const name = vendors.get(wcid);
    if (!name) continue;
    const cell = parseInt(m[2], 16) >>> 0;
    out.push({ name, wcid, cell, x: ((cell >>> 24) & 0xff) * 192 + Number(m[3]), y: ((cell >>> 16) & 0xff) * 192 + Number(m[4]) });
  }
  return out;
}

/** Every vendor spawn in the era's world data under the first data root that has it, or null. */
export function loadVendorSpots(era: EraPlan, roots: string[]): VendorSpot[] | null {
  if (!era.worldCore) return null;
  for (const root of roots) {
    const core = join(root, era.worldCore);
    const vdir = join(core, '9 WeenieDefaults/SQL/Vendor');
    const ldir = join(core, '6 LandBlockExtendedData/SQL');
    if (!existsSync(vdir) || !existsSync(ldir)) continue;
    const files = sqlFiles(vdir);
    const vendors = vendorWeenies(files);
    const general = new Set<number>();
    for (const f of files) {
      const head = readFileSync(f, 'utf8').slice(0, 600);
      const m = /VALUES \((\d+), '([^']*)'/.exec(head);
      const id = m ? Number(m[1]) : NaN;
      if (m && (GENERAL_VENDOR.test(m[2]) || GENERAL_VENDOR.test(vendors.get(id) ?? ''))) general.add(id);
    }
    const spots = readdirSync(ldir).filter((f) => f.endsWith('.sql'))
      .flatMap((f) => vendorSpotsIn(readFileSync(join(ldir, f), 'utf8'), vendors))
      .map((v) => ({ ...v, general: general.has(v.wcid) }));
    if (spots.length) return spots;
  }
  return null;
}

/** The nearest vendor spawn to a global position within `maxM` metres, or null. */
export function nearestVendorSpot(spots: VendorSpot[] | null, at: { x: number; y: number } | null, maxM = 1500, onlyGeneral = false): (VendorSpot & { dist: number }) | null {
  if (!spots || !at) return null;
  let best: (VendorSpot & { dist: number }) | null = null;
  for (const v of spots) {
    if (onlyGeneral && !v.general) continue;
    const dist = Math.hypot(v.x - at.x, v.y - at.y);
    if (dist <= maxM && (!best || dist < best.dist)) best = { ...v, dist };
  }
  return best;
}

export const cellTarget = (cell: number): string => `0x${(cell >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

/** The nearest town to map coordinates text ("42.1N, 33.6E") within `maxUnits` map units (0.1 = 24 m), or null. */
export function nearestTown(coords: string | null | undefined, towns: EraPlan['towns'], maxUnits = 6): { name: string; at: string; units: number } | null {
  const c = coords ? parseMapCoordsText(coords) : null;
  if (!c) return null;
  let best: { name: string; at: string; units: number } | null = null;
  for (const [name, ns, ew] of towns) {
    const units = Math.hypot(c.ns - ns, c.ew - ew);
    if (units <= maxUnits && (!best || units < best.units)) best = { name, at: `${Math.abs(ns).toFixed(1)}${ns < 0 ? 'S' : 'N'}, ${Math.abs(ew).toFixed(1)}${ew < 0 ? 'W' : 'E'}`, units };
  }
  return best;
}

// ── Vendor listing ──────────────────────────────────────────────────────────

export interface VendorRow { guid: number; name: string; price: number; service: boolean }

/** The rows of the agent's vendor listing (AgentApi.vendorView): "  #<hex> <name>  <price>[  (stack n)][  (service: …)]". */
export function parseVendorListing(message: string): VendorRow[] {
  const out: VendorRow[] = [];
  for (const line of message.split('\n')) {
    const m = /^\s+#([0-9a-f]+) (.+?)  (\d+)(.*)$/.exec(line);
    if (m) out.push({ guid: parseInt(m[1], 16) >>> 0, name: m[2], price: Number(m[3]), service: /\(service:/.test(m[4]) });
  }
  return out;
}

/** The cheapest goods (not a service) the purse pays for. */
export function cheapestAffordable(rows: VendorRow[], purse: number | undefined): VendorRow | null {
  const goods = rows.filter((r) => !r.service && r.price > 0 && (purse === undefined || r.price <= purse)).sort((a, b) => a.price - b.price);
  return goods[0] ?? null;
}

/** A vendor's item with its ItemType, as the vendor window holds it. */
export interface VendorStockRow { guid: number; name: string; price: number; itemType?: number; service?: boolean }

/** What the later steps need and a fresh character may not hold: a healing kit, food, a caster, a spell scroll. */
export type SupplyKind = 'kit' | 'food' | 'caster' | 'scroll';
export const SUPPLY_KINDS: readonly SupplyKind[] = ['kit', 'caster', 'food', 'scroll'];

const asItem = (r: VendorStockRow): AgentItem => ({ guid: r.guid, name: r.name, where: 'vendor', itemType: r.itemType });
/** Whether a vendor's item is of a kind: by its ItemType where the window has it (INVENTORY_KINDS), else by name. */
export function supplyMatches(kind: SupplyKind, r: VendorStockRow): boolean {
  if (r.service) return false;
  const it = asItem(r);
  switch (kind) {
    case 'kit': return INVENTORY_KINDS.kit(it) && /heal/i.test(r.name);
    case 'scroll': return INVENTORY_KINDS.scroll(it);
    case 'caster': return r.itemType !== undefined ? (r.itemType & 0x8000) !== 0 : /\b(wand|staff|orb|sceptre|scepter|baton)\b/i.test(r.name);
    case 'food': return r.itemType !== undefined ? INVENTORY_KINDS.food(it) : /\b(bread|apple|meat|cheese|fish|egg|pie|cake|stew|grapes|cabbage|carrot|mushroom)\b/i.test(r.name);
  }
}
/** Whether the pack already holds one of a kind (so nothing need be bought). */
export function holdsSupply(kind: SupplyKind, inv: AgentItem[]): boolean {
  return inv.some((i) => kind === 'caster' ? ((i.itemType ?? 0) & 0x8000) !== 0
    : kind === 'kit' ? INVENTORY_KINDS.kit(i) && /heal/i.test(i.name)
      : INVENTORY_KINDS[kind](i));
}

/**
 * What to buy for the later steps: per kind not already held, the cheapest the purse still pays for, in
 * SUPPLY_KINDS order (the kit and a caster first: they unlock the most). Each kind not bought says why.
 */
export function planSupplies(stock: VendorStockRow[], inv: AgentItem[], purse: number): { buy: Array<{ kind: SupplyKind; row: VendorStockRow }>; why: Partial<Record<SupplyKind, string>> } {
  const buy: Array<{ kind: SupplyKind; row: VendorStockRow }> = [];
  const why: Partial<Record<SupplyKind, string>> = {};
  let left = purse;
  for (const kind of SUPPLY_KINDS) {
    if (holdsSupply(kind, inv)) continue;
    const rows = stock.filter((r) => supplyMatches(kind, r)).sort((a, b) => a.price - b.price);
    if (!rows.length) { why[kind] = 'the vendor sells none'; continue; }
    if (rows[0].price > left) { why[kind] = `the cheapest at the vendor, ${rows[0].name}, costs ${rows[0].price} and ${left} pyreals are left`; continue; }
    buy.push({ kind, row: rows[0] });
    left -= rows[0].price;
  }
  return { buy, why };
}

// ── Step definitions ────────────────────────────────────────────────────────

type Obs = { me: AgentSelf | null; nearby: AgentObject[]; remembered: AgentObject[]; dialogs: Array<{ text: string; buttons: string[] }>; windows?: string[] };
const observe = (ctx: StepContext, o: Record<string, unknown>): Promise<Obs> => ctx.driver.call<Obs>('observe', [o], 60_000);
const self = (ctx: StepContext): Promise<AgentSelf | null> => ctx.driver.call<AgentSelf | null>('self');
const shots = async (ctx: StepContext, ...names: string[]): Promise<string[]> => (await Promise.all(names.map((n) => ctx.driver.screenshot(n)))).filter((p): p is string => !!p);
const msg = (r: AgentResult | null | undefined): string => (r?.message ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' / ').slice(0, 400);

export const enterWorldStep: Step = {
  id: 'enter-world', title: 'Enter the world', required: true, timeoutMs: 420_000,
  async run(ctx) {
    const r = await ctx.driver.enterWorld();
    if (!r.ok) return fail(r.detail);
    const me = await self(ctx);
    if (!me) return fail('the page is in the world but the agent API has no character');
    ctx.state.character = me.name;
    return ok(`${r.detail}; in the world as ${me.name}, level ${me.level}, at ${me.coords ?? me.cell}`, { screenshots: await shots(ctx, 'enter-world') });
  },
};

const NO_KEY = /has no key bound|no key or keymap action/i;

export function panelStep(p: PanelSpec): Step {
  return {
    id: `panel-${p.id}`, title: `Open and close: ${p.title}`, timeoutMs: 60_000,
    async run(ctx) {
      const { driver } = ctx;
      await driver.call('close', ['all']);
      await driver.sleep(400);
      let used: string | null = null;
      const tried: string[] = [];
      for (const action of p.actions) {
        const r = await driver.call<AgentResult>('press', [action]);
        if (r.ok) { used = `${action}: ${r.message}`; break; }
        if (NO_KEY.test(r.message)) { tried.push(r.message); continue; }
        return fail(`pressing "${action}" failed: ${r.message}`);
      }
      if (!used && p.indicator) return indicatorPanel(ctx, p, tried);
      if (!used) return skip(`no key opens it in this era (${tried.join('; ')})`);
      await driver.sleep(900);
      const open = await driver.uiState();
      if (!open?.[p.flag]) return fail(`${used}, and the panel did not open (${p.flag} is ${String(open?.[p.flag])})`, { screenshots: await shots(ctx, `panel-${p.id}-not-open`) });
      const screenshots = await shots(ctx, `panel-${p.id}`);
      const tab = p.id === 'attributes' || p.id === 'skills' ? ` (character tab: ${String(open.charPanelTab)})` : p.id === 'fellowship' ? ` (social tab: ${String(open.socialTab)})` : '';
      const again = await driver.call<AgentResult>('press', [p.actions.find((a) => used!.startsWith(a))!]);
      await driver.sleep(900);
      const after = await driver.uiState();
      if (after?.[p.flag]) {
        await driver.call('close', ['all']);
        return fail(`opened with ${used}${tab}, but pressing it again (${again.message}) left it open`, { screenshots });
      }
      return ok(`opened with ${used}${tab}; the same key closed it`, { screenshots });
    },
  };
}

/** A panel with no key in this era, opened and closed by its HUD indicator, as that era's players did. */
async function indicatorPanel(ctx: StepContext, p: PanelSpec, tried: string[]): Promise<StepOutcome> {
  const { driver } = ctx;
  const first = await driver.clickIndicator(p.indicator!);
  if (!first.found) return skip(`no key opens it in this era (${tried.join('; ')}), and no ${p.indicator} indicator is drawn`);
  if (!first.lit) return skip(`no key opens it in this era; its indicator is unlit (nothing in effect), so it does not open`);
  await driver.sleep(900);
  if (!(await driver.uiState())?.[p.flag]) return fail(`clicked the lit ${p.indicator} indicator, and the panel did not open`, { screenshots: await shots(ctx, `panel-${p.id}-not-open`) });
  const screenshots = await shots(ctx, `panel-${p.id}`);
  await driver.clickIndicator(p.indicator!);
  await driver.sleep(900);
  if ((await driver.uiState())?.[p.flag]) {
    await driver.call('close', ['all']);
    return fail(`opened by its indicator, but a second click left it open`, { screenshots });
  }
  return ok(`opened by clicking the ${p.indicator} indicator (no key in this era); a second click closed it`, { screenshots });
}

// ── --admin spawns for the persistent gate character ───────────────────────

/**
 * The live gate plays one persistent character per era, so what it holds and what roams where it stands drift run to
 * run (2026-12-02, run 14218e6444aa: its only sellable-looking item was the Grocer's own Water, and the only creature
 * near Holtburg was The Chicken). With --admin a step spawns what it lacks instead of skipping. ACE and ClassicACE
 * (AdminCommands.cs, Developer): `@ci <wcid> [n]` into the pack (HandleCI, n = the stack size), `@createliveops <wcid>
 * 1 <seconds>` into the world in front of you (HandleCreateLiveOps: a lifespan, so a creature the step leaves alive
 * is gone by itself). The AC1999 server is left out: its gate runs had none of these skips.
 */
export interface AdminSpawn { inPack: (wcid: number, stack?: number) => string; inWorld: (wcid: number, lifespanS: number) => string }
/** What the spawn commands answer: expected chatter, not the client's refusals. */
export const ADMIN_SPAWN_CHATTER = /spawn|creat|couldn't find|can't be spawned|stacksize|lifespan/i;
export function adminSpawn(era: EraPlan): AdminSpawn | null {
  if (era.key === 'ac1999-retail') return null;
  return { inPack: (w, n) => (n ? `@ci ${w} ${n}` : `@ci ${w}`), inWorld: (w, s) => `@createliveops ${w} 1 ${s}` };
}

/**
 * Items a vendor buys by ItemType, sellable in both ACE worlds (ACE-World-16PY and ClassicACE CustomDM: Value > 0, no
 * IsSellable false): Apple (258, TYPE_FOOD 0x20, what a Grocer or Shopkeeper buys) and Dagger (314, TYPE_MELEE_WEAPON 0x1).
 */
export const SELL_SPAWNS: ReadonlyArray<{ wcid: number; name: string; itemType: number }> = [
  { wcid: 258, name: 'Apple', itemType: 0x20 },
  { wcid: 314, name: 'Dagger', itemType: 0x1 },
];

/** What to spawn for a vendor that buys these item types (its profile unknown: the first), or null when it buys none of them. */
export function sellSpawnFor(buys: { itemTypes: number } | undefined): (typeof SELL_SPAWNS)[number] | null {
  if (!buys) return SELL_SPAWNS[0];
  return SELL_SPAWNS.find((s) => ((buys.itemTypes >>> 0) & s.itemType) !== 0) ?? null;
}

/**
 * The creature the kill step spawns when none near is safe: a Brown Rabbit (2567; end of retail level 2, 5 health, hits
 * up to 7, no spells; ClassicACE CustomDM level 1), inside PREY_LIMITS and on FALLBACK_PREY, living 10 minutes.
 */
export const PREY_SPAWN = { wcid: 2567, name: 'Brown Rabbit', lifespanS: 600 } as const;

/** The step's admin spawn command for the prey, or null (no --admin, or the era has none). */
export function preySpawnCommand(era: EraPlan, admin: boolean | undefined): string | null {
  const s = admin ? adminSpawn(era) : null;
  return s ? s.inWorld(PREY_SPAWN.wcid, PREY_SPAWN.lifespanS) : null;
}

/** The step's admin spawn command for something this vendor buys, or null. */
export function sellSpawnCommand(era: EraPlan, admin: boolean | undefined, buys: { itemTypes: number } | undefined): { text: string; name: string; wcid: number } | null {
  const s = admin ? adminSpawn(era) : null;
  const pick = s ? sellSpawnFor(buys) : null;
  return s && pick ? { text: s.inPack(pick.wcid), name: pick.name, wcid: pick.wcid } : null;
}

export const vendorBuyStep: Step = {
  id: 'vendor-buy', title: 'Walk to a vendor and buy an item', timeoutMs: 240_000,
  async run(ctx) {
    const { driver } = ctx;
    const inView = async (): Promise<AgentObject[]> => {
      const o = await observe(ctx, { filter: 'vendor', radius: 400, max: 10 });
      return [...o.nearby, ...o.remembered].filter((x) => x.kind === 'vendor').sort((a, b) => a.dist - b.dist);
    };
    const pickVendor = (vs: AgentObject[], want?: string): AgentObject | undefined =>
      vs.find((x) => want !== undefined && x.name === want) ?? vs.find((x) => GENERAL_VENDOR.test(x.name)) ?? vs[0];
    let seen = await inView();
    let v: AgentObject | undefined = seen.find((x) => GENERAL_VENDOR.test(x.name));
    let walked = '';
    if (!v && ctx.vendorSpots?.length) {
      // A general goods vendor buys what we sell and sells the supplies: prefer one within 600 m to a specialist in view.
      const at = await driver.call<{ x: number; y: number } | null>('where');
      const gen = nearestVendorSpot(ctx.vendorSpots, at, 600, true);
      const seenNames = new Set(seen.map((x) => x.name));
      if (gen) {
        if (!seenNames.has(gen.name)) {
          const w = await driver.call<AgentResult>('walkTo', [cellTarget(gen.cell), { stopOnAggro: false }], 200_000);
          walked = ` (walked to the general vendor ${gen.name}'s room ${cellTarget(gen.cell)}, ${gen.dist.toFixed(0)} m, from the world data: ${msg(w)})`;
          seen = await inView();
        }
        v = pickVendor(seen, gen.name);
      }
    }
    if (!v) v = seen[0];
    if (!v) {
      // Shopkeepers stand indoors, out of view (or out of the server's range) from the start spot: walk to the nearest
      // one the era's world data places, into its room by its cell (walk_to routes through the building's door).
      // Run 2 of 2026-10-23 started in another Holtburg building (0xA9B00111) with Hudriffa (0xA9B00102) out of view.
      const spot = ctx.vendorSpots?.length ? nearestVendorSpot(ctx.vendorSpots, await driver.call<{ x: number; y: number } | null>('where')) : null;
      if (spot) {
        const w = await driver.call<AgentResult>('walkTo', [cellTarget(spot.cell), { stopOnAggro: false }], 200_000);
        walked = ` (walked to ${spot.name}'s room ${cellTarget(spot.cell)}, ${spot.dist.toFixed(0)} m, from the world data: ${msg(w)})`;
        v = pickVendor(await inView(), spot.name);
      }
    }
    if (!v) {
      // No world data: walk into the nearest town, as a player does.
      const town = nearestTown((await self(ctx))?.coords, ctx.era.towns);
      if (town) {
        const w = await driver.call<AgentResult>('walkTo', [town.at, { stopOnAggro: false }], 200_000);
        walked += ` (walked into ${town.name} at ${town.at} first: ${msg(w)})`;
        v = pickVendor(await inView());
      }
    }
    if (!v) return skip(`no vendor in view or remembered within 400 m${walked}`);
    let opened = await driver.call<AgentResult>('vendorAt', [v.guid, null], 200_000);
    if (!opened.ok && VENDOR_BUSY.test(opened.message)) {
      await driver.sleep(VENDOR_BUSY_WAIT_MS);
      opened = await driver.call<AgentResult>('vendorAt', [v.guid, null], 200_000);
    }
    if (!opened.ok) return fail(`${v.name} #${v.guid.toString(16)} (${v.dist.toFixed(0)} m): ${msg(opened)}`, { allow: VENDOR_WALK_ALLOW });
    ctx.state.vendor = { guid: v.guid, name: v.name };
    const screenshots = await shots(ctx, 'vendor-open');
    const me = await self(ctx);
    const pick = cheapestAffordable(parseVendorListing(opened.message), me?.pyreals);
    if (!pick) return skip(`${v.name} sells nothing ${me?.pyreals ?? 0} pyreals pay for`, { screenshots, allow: VENDOR_WALK_ALLOW });
    const before = await driver.call<AgentItem[]>('inventory');
    const bought = await driver.call<AgentResult>('buy', [pick.guid, 1, v.guid], 60_000);
    if (!bought.ok) return fail(`buying ${pick.name} (${pick.price}) from ${v.name}: ${msg(bought)}`, { screenshots, allow: VENDOR_WALK_ALLOW });
    // A new object, or (a stackable buy merged onto a stack the character held) that stack grown; the stack size can
    // arrive a moment after the buy's answer, so look for up to 3 s.
    let got: AgentItem | null = null;
    for (let i = 0; i < 7 && !got; i++) {
      if (i) await driver.sleep(500);
      got = purchaseLanded(before, await driver.call<AgentItem[]>('inventory'), pick.name);
    }
    if (!got) return fail(`the buy of ${pick.name} answered "${msg(bought)}" but nothing new is in the pack and no stack of it grew`, { screenshots });
    ctx.state.bought = { guid: got.guid, name: got.name };
    const merged = before.some((b) => b.guid === got!.guid);
    // A busy vendor on the way in (the server's "<vendor> is busy.", the use retried) is expected, as for a player.
    return ok(`at ${v.name}${walked}: bought ${got.name} #${got.guid.toString(16)} for ${pick.price}${merged ? ` (onto the stack held, now ${got.stack ?? '?'})` : ''}`, { screenshots, allow: VENDOR_WALK_ALLOW });
  },
};

/**
 * Where a purchase landed: a new object (the bought name first), else a held stack of that name that grew. The live
 * gate's first fast run (ClassicACE, 2026-11-07): an Arrow bought "onto a stack of 1" made no new object, and the
 * step failed though the purchase had landed.
 */
export function purchaseLanded(before: AgentItem[], after: AgentItem[], name: string): AgentItem | null {
  const had = new Map(before.map((i) => [i.guid, i]));
  const same = (i: AgentItem) => i.name.toLowerCase() === name.toLowerCase();
  const fresh = after.filter((i) => !had.has(i.guid));
  const n = fresh.find(same) ?? fresh[0];
  if (n) return n;
  return after.find((i) => same(i) && (i.stack ?? 1) > (had.get(i.guid)?.stack ?? 1)) ?? null;
}

/**
 * ACE's answer to a sell list holding an item the vendor won't take: an InventoryServerSaveFailed with WeenieError None
 * (0x0000) that nothing shows (Player_Commerce.HandleActionSellItem). Expected once a sale attempt was refused.
 */
export const refusedSaleEcho = (r: RefusalSeen): boolean => r.source === 'server' && r.context === 'inventory_failed' && r.code === 'we:0x0000' && r.sink === 'none';

/** Refusals a sale may get: a vendor that doesn't buy that kind. */
/** A use refused because the server had the target (a vendor mid-emote) or the player busy. */
// "You're too busy!" (the player) and "<vendor> is busy." (the vendor mid-motion: the AC1999 server, fast run 2 of
// 2026-11-07, Hudriffa after the sale's "Thank you"): a player waits and uses again.
export const VENDOR_BUSY = /too busy|\bis busy\b/i;
export const VENDOR_BUSY_WAIT_MS = 3_000;
/**
 * The walk to the shopkeeper Uses the shop's door and walks on, and the Use of the vendor that follows can reach the
 * server while it is still walking the character to that door: the server drops the door Use with "Action cancelled!"
 * (WeenieError 0x36), as it does for a player who clicks the door and then the shopkeeper. The door is open or the
 * vendor is reached another way; the step's own result (the vendor opened, the item bought) is the check. AC1999 gate
 * run of bea40f4901ec, 2026-12-22: spew "Using the Door", "Action cancelled!", "Approaching Merchant", then the buy.
 */
export const DOOR_USE_CANCELLED = /^Action cancelled!$/;
const VENDOR_WALK_ALLOW: RegExp[] = [VENDOR_BUSY, DOOR_USE_CANCELLED];
const SALE_REFUSED = /cannot be sold|can't be sold|unsellable|not interested|doesn't (buy|want)|won't buy|no value/i;

/**
 * After a sale that went through: the era's silent 0xA0 echo (EraPlan.saleEchoesInventoryFailed): a server
 * InventoryServerSaveFailed with error 55 (0x37, "Unable to move to object!") that the player was not shown (sink none).
 * Shown anywhere, or any other code, it still fails the step.
 */
export function saleEcho(era: EraPlan): ((r: RefusalSeen) => boolean) | undefined {
  if (!era.saleEchoesInventoryFailed) return undefined;
  return (r) => r.source === 'server' && r.context === 'inventory_failed' && r.code === 'we:0x0037' && r.sink === 'none';
}

/**
 * The items this vendor buys (VendorProfile::InqAcceptability against its merchandise mask and value range), in the
 * given order. The live gate's first fast run (2026-11-07) offered an EoR Grocer Water and two Foci: all three
 * refused, each refusal a client notice, and the step failed on them. No profile known: every item (the old way).
 */
export function sellableTo<T extends Pick<AgentItem, 'itemType' | 'value' | 'stack'>>(items: T[], buys: AgentVendor['buys'] | undefined, rule: 'eor' | 'ac1999'): T[] {
  if (!buys) return items;
  return items.filter((i) => vendorInqAcceptability({ itemType: i.itemType ?? 0, value: i.value ?? 0, stackSize: i.stack ?? 1 }, buys, rule) === VENDOR_ACCEPTABILITY.ok);
}

/** The era's server would refuse this item from this vendor for its mana (EraPlan.vendorsRefuseMagicUnlessDealer). */
export function refusesMagic(era: Pick<EraPlan, 'vendorsRefuseMagicUnlessDealer'>, buys: AgentVendor['buys'] | undefined, item: Pick<AgentItem, 'mana'>): boolean {
  return era.vendorsRefuseMagicUnlessDealer && buys?.magic === false && (item.mana?.max ?? 0) > 0;
}

export const vendorSellStep: Step = {
  id: 'vendor-sell', title: 'Sell an item to the vendor', timeoutMs: 180_000,
  async run(ctx) {
    const { driver, state } = ctx;
    if (!state.vendor) return skip('no vendor window was opened');
    // Its window first, so its profile (what it buys) is known.
    await driver.call<AgentResult>('vendorAt', [state.vendor.guid, null], 120_000).catch(() => null);
    const v = await driver.call<AgentVendor | null>('vendorData').catch(() => null);
    const buys = v && v.guid === state.vendor.guid ? v.buys : undefined;
    // One item, known sellable, sold and judged (fast run 2, 2026-11-07: the bought Water was tried first and
    // refused as unsellable, and that refusal failed a step whose next item sold). An appraisal says
    // IsSellable / Retained (AgentItem.unsellable); the first candidate it doesn't rule out is the one sold.
    const ruledOut: string[] = [];
    const pick = async (): Promise<{ it: AgentItem | null; why: string }> => {
      const inv = await driver.call<AgentItem[]>('inventory');
      // What the vendor itself sold (the purchase) last: shop stock is often unsellable (water, the EoR Grocer's).
      const pool = [
        ...inv.filter((i) => i.where !== 'equipped' && INVENTORY_KINDS.sell(i) && i.guid !== state.bought?.guid),
        ...(state.bought ? inv.filter((i) => i.guid === state.bought!.guid) : []),
      ];
      if (!pool.length) return { it: null, why: 'nothing in the pack a vendor pays for' };
      const candidates = sellableTo(pool, buys, ctx.era.key === 'ac1999-retail' ? 'ac1999' : 'eor').slice(0, 3);
      if (!candidates.length) return { it: null, why: `${state.vendor!.name} buys none of what the pack holds (its trade: item types 0x${(buys!.itemTypes >>> 0).toString(16)}; held: ${pool.slice(0, 4).map((c) => c.name).join(', ')})` };
      for (const c of candidates) {
        if (ruledOut.some((r) => r.startsWith(`${c.name} (`))) continue;
        await driver.call<AgentResult>('appraise', [c.guid, { quiet: true }], 20_000).catch(() => null);
        const now = (await driver.call<AgentItem[]>('inventory')).find((i) => i.guid === c.guid);
        if (!now) continue;
        if (now.unsellable) { ruledOut.push(`${c.name} (unsellable)`); continue; }
        if (refusesMagic(ctx.era, buys, now)) { ruledOut.push(`${c.name} (has mana; ${state.vendor!.name} doesn't deal magic items)`); continue; }
        return { it: now, why: '' };
      }
      return { it: null, why: `nothing held that ${state.vendor!.name} buys is sellable: ${ruledOut.join(', ')}` };
    };
    let { it, why } = await pick();
    let spawnNote = '';
    // --admin: the persistent character holds nothing this vendor buys (run 14218e6444aa: only the Grocer's own
    // Water): spawn something of its trade and pick again.
    const spawn = !it ? sellSpawnCommand(ctx.era, ctx.admin, buys) : null;
    if (spawn) {
      const had = new Set((await driver.call<AgentItem[]>('inventory')).map((i) => i.guid));
      await driver.chat(spawn.text);
      let got: AgentItem | undefined;
      for (let i = 0; i < 20 && !got; i++) {
        await driver.sleep(500);
        got = (await driver.call<AgentItem[]>('inventory')).find((x) => !had.has(x.guid) && x.name === spawn.name);
      }
      spawnNote = got ? ` (${why}: spawned ${got.name} #${got.guid.toString(16)} with ${spawn.text})` : ` (${why}; ${spawn.text} brought nothing)`;
      ctx.log(`   sell: ${spawnNote.trim()}`);
      if (got) ({ it, why } = await pick());
    }
    if (!it) {
      await driver.call('close', ['vendor']);
      return skip(`${why}${spawnNote}`, { allow: [ADMIN_SPAWN_CHATTER] });
    }
    const r = await driver.call<AgentResult>('sell', [it.guid, null, state.vendor.guid], 60_000);
    const screenshots = await shots(ctx, r.ok ? 'vendor-sold' : 'vendor-not-sold');
    await driver.call('close', ['vendor']);
    const passed = (ruledOut.length ? ` (passed over: ${ruledOut.join(', ')})` : '') + spawnNote;
    if (!r.ok) return fail(`selling ${it.name} #${it.guid.toString(16)} to ${state.vendor.name} (its trade accepts it, its appraisal allows a sale): ${msg(r)}${passed}`, { screenshots, allow: [ADMIN_SPAWN_CHATTER] });
    const echo = saleEcho(ctx.era);
    return ok(`sold ${it.name} #${it.guid.toString(16)} to ${state.vendor.name}: ${msg(r)}${passed}`, { screenshots, allow: [ADMIN_SPAWN_CHATTER], allowRefusal: (x) => !!echo?.(x) });
  },
};

export const vendorSuppliesStep: Step = {
  id: 'vendor-supplies', title: 'Buy what the later steps use (healing kit, caster, food, scroll)', timeoutMs: 240_000,
  async run(ctx) {
    const { driver, state } = ctx;
    if (!state.vendor) { for (const k of SUPPLY_KINDS) state.supplies[k] = 'no vendor was found'; return skip('no vendor was found'); }
    let opened = await driver.call<AgentResult>('vendorAt', [state.vendor.guid, null], 200_000);
    // The AC1999 server refuses a use while the TARGET is mid-motion (UseChecked: the vendor's
    // "Thank you" after the sale), "You're too busy!", as it would the 1999 client; a player waits.
    const busy = !opened.ok && VENDOR_BUSY.test(opened.message);
    if (busy) {
      await driver.sleep(VENDOR_BUSY_WAIT_MS);
      opened = await driver.call<AgentResult>('vendorAt', [state.vendor.guid, null], 200_000);
    }
    const allow = [VENDOR_BUSY]; // it can come with the window opening all the same; one that stays shut fails here
    if (!opened.ok) {
      const still = VENDOR_BUSY.test(opened.message) ? ' (still "You\'re too busy!" after waiting: a real busy-state problem)' : '';
      return fail(`reopening ${state.vendor.name}${still}: ${msg(opened)}`, { allow });
    }
    // The window's own rows carry ItemType; the listing's text has names and prices only.
    const stock = (await driver.vendorStock()) ?? parseVendorListing(opened.message);
    const inv = await driver.call<AgentItem[]>('inventory');
    const plan = planSupplies(stock, inv, (await self(ctx))?.pyreals ?? 0);
    Object.assign(state.supplies, plan.why);
    const said: string[] = [];
    for (const { kind, row } of plan.buy) {
      const r = await driver.call<AgentResult>('buy', [row.guid, 1, state.vendor.guid], 60_000);
      if (!r.ok) {
        await driver.call('close', ['vendor']);
        return fail(`buying ${row.name} (${kind}, ${row.price}) from ${state.vendor.name}: ${msg(r)}`, { allow });
      }
      said.push(`${kind}: ${row.name} for ${row.price}`);
    }
    const screenshots = await shots(ctx, 'vendor-supplies');
    await driver.call('close', ['vendor']);
    const notBought = Object.entries(plan.why).map(([k, w]) => `${k}: ${w}`);
    const waited = busy ? ` (reopened after "too busy": waited ${VENDOR_BUSY_WAIT_MS / 1000} s)` : '';
    if (!said.length) return skip(`nothing to buy from ${state.vendor.name}${notBought.length ? ` (${notBought.join('; ')})` : ' (every kind already held)'}${waited}`, { screenshots, allow });
    return ok(`bought ${said.join(', ')}${notBought.length ? `; not bought: ${notBought.join('; ')}` : ''}${waited}`, { screenshots, allow });
  },
};

/** The agent's "nothing happened" end to an attack (AgentApi: no swings either way for 20 s). */
export const NO_SWINGS = /no swings either way/i;

/** GameActionType CancelAttack (0x01B7): what the agent sends to give up an attack (retail CM_Combat::Event_CancelAttack @ 006a99e0). */
export const CANCEL_ATTACK_ACTION = 0x01b7;

/**
 * The server's answer to an attack the agent gave up while the server was still running the player to it. ACE and
 * ClassicACE answer a CancelAttack during the melee run-up (ChargeTo / MoveToObject) with "Action cancelled!":
 * HandleActionCancelAttack → PhysicsObj.cancel_moveto → MoveToManager.CancelMoveTo(ActionCancelled) →
 * Player.OnMoveComplete → SendWeenieError(0x36) (Player_Melee.cs, Player_Move.cs). Retail sends the same CancelAttack
 * when a player gives up (selection change, a movement key: ClientCombatSystem::RecvNotice_SelectionChanged @ 0056bd80,
 * AbortAutomaticAttack @ 0056ae90), so a player gets the same line. Only this code, as a WeenieError, answering a
 * CancelAttack the client had just sent; the kill step allows it only after its own give-up (live gate 99e3fd3b667a,
 * 20effad2d459, 1a3370d21a8d, 48f899318dbc: every ClassicACE 0x36 in the bridge log carried action 439 = 0x1B7).
 */
export const answersCancelAttack = (r: RefusalSeen): boolean =>
  r.source === 'server' && r.code === 'we:0x0036' && r.context === 'weenie_error' && r.action === CANCEL_ATTACK_ACTION;

export interface FightResult {
  outcome: 'killed' | 'retreated' | 'dead' | 'lost' | 'refused'; detail: string;
  /**
   * The agent gave the attack up (its target-lost: no swings for 20 s, the server won't attack it, no way there). Its
   * CancelAttack draws "Action cancelled!" from ACE / ClassicACE while the run-up is still going (answersCancelAttack).
   */
  gaveUp?: boolean;
}

/** Fight one creature to its death, backing off below half health. `attackArgs` is the attack's options (a wand casts). */
export async function fight(ctx: StepContext, target: AgentObject, timeoutMs = 120_000): Promise<FightResult> {
  const { driver } = ctx;
  const r = await driver.call<AgentResult>('attack', [target.guid, {}], 60_000);
  if (!r.ok && !r.targetGone) return { outcome: 'refused', detail: msg(r) };
  if (r.targetGone) return { outcome: 'killed', detail: `it was already dead: ${msg(r)}` };
  const end = driver.now() + timeoutMs;
  let nudged = false;
  while (driver.now() < end) {
    const evs = await driver.call<Array<{ type: string; text: string; guid?: number }>>('waitFor', [{ types: ['target-died', 'death', 'vitals-low', 'target-lost'], healthBelow: 0.5 }, 4000], 15_000).catch(() => []);
    const me = await self(ctx);
    if (!me || me.dead || evs.some((e) => e.type === 'death')) return { outcome: 'dead', detail: 'the character died' };
    const died = evs.find((e) => e.type === 'target-died' && (e.guid === undefined || e.guid === target.guid));
    if (died) return { outcome: 'killed', detail: died.text };
    if (me.health.cur / Math.max(1, me.health.max) < 0.5) {
      const w = await driver.call<AgentResult>('walkTo', [awayFrom(target.bearing, 40), { flee: true, stopOnAggro: false }], 60_000).catch((e: Error) => ({ ok: false, message: e.message }));
      return { outcome: 'retreated', detail: `health fell to ${Math.round((100 * me.health.cur) / me.health.max)}%: backed off (${msg(w)})` };
    }
    if (evs.some((e) => e.type === 'target-lost')) return { outcome: 'lost', detail: evs.find((e) => e.type === 'target-lost')!.text, gaveUp: true };
    // An attack that stopped (the server ended the swings) is sent once more, as a player clicks again.
    if (!nudged && driver.now() > end - timeoutMs / 2) {
      nudged = true;
      const again = await driver.call<AgentResult>('attack', [target.guid, {}], 60_000);
      if (again.targetGone) return { outcome: 'killed', detail: msg(again) };
    }
  }
  return { outcome: 'lost', detail: `not dead after ${Math.round(timeoutMs / 1000)} s` };
}

/** Prey within this many metres is taken before any farther one (a long walk is where a fight goes wrong). */
export const NEAR_PREY_M = 50;

async function findPrey(ctx: StepContext, exclude: number[] = []): Promise<{ prey: AgentObject | null; note: string }> {
  const o = await observe(ctx, { filter: 'monster', radius: 150, max: 40, levels: true });
  const places = await ctx.driver.placeOf(o.nearby.filter((x) => x.kind === 'monster').map((x) => x.guid));
  const sameFloor = (x: AgentObject) => sameFloorOnly(places.me, places.objects[x.guid] ?? 'unknown');
  const near = pickPrey(o.nearby, ctx.facts, { exclude, sameFloor, maxDist: NEAR_PREY_M });
  const p = near.prey ? near : pickPrey(o.nearby, ctx.facts, { exclude, sameFloor });
  return { prey: p.prey, note: p.prey ? p.why : `no safe creature within 150 m${p.rejected.length ? ` (passed over: ${p.rejected.slice(0, 8).join('; ')})` : ' (none in view)'}` };
}

/**
 * --admin: spawn PREY_SPAWN in front of the character and take it as the prey (chosen by the data above, so not
 * judged again by name: ClassicACE has no world SQL and may not send its level). Null without --admin or a spawn
 * command; else the new creature (or none) and what was done. It has a lifespan, so one left alive goes by itself.
 */
async function spawnPrey(ctx: StepContext, why: string, attempt: number): Promise<{ prey: AgentObject | null; note: string } | null> {
  const cmd = preySpawnCommand(ctx.era, ctx.admin);
  if (!cmd) return null;
  const { driver } = ctx;
  // A clear spot first (the ClassicACE gate run of 2026-12-02 spawned one behind a building wall at 0xA9B40033:
  // "a wall stands between you", no swings either way): out of any building, then facing PREY_SPAWN_CLEAR_M of open
  // ground (the movement probe), so @createliveops' "in front of you" is on it. A retry first walks on along it.
  const out = await walkOutOfBuilding(ctx);
  // Never indoors: ACE places a command's creature 5 m in front, in the character's own cell's context
  // (AdminCommands.CreateObjectForCommand), so from a room it lands in a room, behind a wall.
  if (out.place !== 'outdoors') {
    const note = `${out.note}not spawning a ${PREY_SPAWN.name}: the character is in ${out.place === 'dungeon' ? 'a dungeon' : 'a building'} (${out.cell === null ? 'cell unknown' : cellTarget(out.cell)}), where a spawn lands in a room`;
    ctx.log(`   prey: ${note}`);
    return { prey: null, note: `${why}; ${note}` };
  }
  const at = await driver.call<{ x: number; y: number; heading: number } | null>('where');
  let heading = at ? await openHeading(ctx, PREY_SPAWN_CLEAR_M, at) : null;
  const setup: string[] = out.note ? [out.note.replace(/; $/, '')] : [];
  // ClassicACE refuses a swing with a closed door within 2 m of either and no clear line of sight ("You can't quite
  // reach your target!", Creature_Navigation.cs IsBlockedByDoor): off the shop's step first (gate 2fcf3e06ce07).
  const byDoor = (await observe(ctx, { radius: PREY_DOOR_CLEAR_M, max: 60 })).nearby.some((x) => x.kind === 'door' && x.dist <= PREY_DOOR_CLEAR_M);
  if (heading !== null && (attempt > 0 || byDoor)) {
    const w = await driver.call<AgentResult>('walkTo', [`${PREY_RETRY_WALK_M}m ${compassPoint(heading)}`, { stopOnAggro: false }], 60_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    setup.push(`walked ${PREY_RETRY_WALK_M} m ${compassPoint(heading)} ${attempt > 0 ? 'to try again' : 'off a door'} (${msg(w)})`);
    const there = await driver.call<{ x: number; y: number; heading: number; cell: number } | null>('where');
    heading = there && isOutdoorCell(there.cell) ? await openHeading(ctx, PREY_SPAWN_CLEAR_M, there) : null;
  }
  if (heading === null) {
    const note = `${setup.length ? `${setup.join('; ')}; ` : ''}not spawning a ${PREY_SPAWN.name}: no ${PREY_SPAWN_CLEAR_M} m of open ground in any of eight directions`;
    ctx.log(`   prey: ${note}`);
    return { prey: null, note: `${why}; ${note}` };
  }
  await driver.call('turn', [heading]);
  await driver.sleep(800);
  setup.push(`faced ${Math.round(heading)}° (${PREY_SPAWN_CLEAR_M} m open)`);
  const monsters = async (): Promise<AgentObject[]> => (await observe(ctx, { filter: 'monster', radius: 40, max: 40 })).nearby.filter((x) => x.kind === 'monster');
  const had = new Set((await monsters()).map((x) => x.guid));
  await driver.chat(cmd);
  let prey: AgentObject | undefined;
  for (let i = 0; i < 20 && !prey; i++) {
    await driver.sleep(500);
    prey = (await monsters()).find((x) => !had.has(x.guid) && x.name === PREY_SPAWN.name);
  }
  const how = setup.length ? ` (${setup.join('; ')})` : '';
  const note = prey
    ? `${why}; spawned a ${PREY_SPAWN.name} #${prey.guid.toString(16)} ${prey.dist.toFixed(0)} m off with ${cmd}${how} (level 2, 5 health, hits up to 7, no spells; gone in ${PREY_SPAWN.lifespanS / 60} min)`
    : `${cmd}${how} brought no ${PREY_SPAWN.name} within 10 s`;
  ctx.log(`   prey: ${note}`);
  return { prey: prey ?? null, note };
}

/** Open ground the spawn spot needs ahead (ACE TryCreateObject places it about 2 m in front; the rest is room to fight). */
export const PREY_SPAWN_CLEAR_M = 12;
/** Spawns per kill step: a spawn the attack never reaches gets one more, from a spot this far along open ground. */
export const PREY_SPAWN_TRIES = 2;
export const PREY_RETRY_WALK_M = 10;
/** A door this near is walked away from before a spawn: 2 m of the server's rule and the 5 m the creature lands ahead. */
export const PREY_DOOR_CLEAR_M = 7;

/**
 * The landscape cell a global position (x east, y north; 192 m landblocks of 8 x 8 cells of 24 m) lies in:
 * 0xXXYY00NN with NN = cellX * 8 + cellY + 1 (Holtburg's POI landing, [84 7.1] in 0xA9B4, is 0xA9B40019).
 */
export function outdoorCellAt(x: number, y: number): number | null {
  const lbx = Math.floor(x / 192), lby = Math.floor(y / 192);
  if (lbx < 0 || lby < 0 || lbx > 0xfe || lby > 0xfe) return null;
  const cx = Math.min(7, Math.floor((x - lbx * 192) / 24)), cy = Math.min(7, Math.floor((y - lby * 192) / 24));
  return ((lbx << 24) | (lby << 16) | (cx * 8 + cy + 1)) >>> 0;
}

/** Where to walk out of a building to: the landscape cell under you, then the four 24 m beyond it (N, E, S, W). */
export function outdoorCellsAround(at: { x: number; y: number }): number[] {
  const out: number[] = [];
  for (const [dx, dy] of [[0, 0], [0, 24], [24, 0], [0, -24], [-24, 0]]) {
    const c = outdoorCellAt(at.x + dx, at.y + dy);
    if (c !== null && !out.includes(c)) out.push(c);
  }
  return out;
}

/** An outdoor (landscape) cell: low word under 0x100 (placeOf's own rule); an interior cell is 0x0100 and up. */
export const isOutdoorCell = (cell: number | null | undefined): boolean => cell !== null && cell !== undefined && ((cell >>> 0) & 0xffff) < 0x100;

/**
 * Where the character is, by its cell first: a landscape cell is outdoors; an interior cell is a dungeon only when
 * placeOf says so, else a building's room. placeOf alone can say 'unknown' for a room whose EnvCell the page hasn't
 * loaded; on ClassicACE the kill step then spawned its rabbit inside Holtburg's Grocer (0xA9B40141, from 0xA9B4016A;
 * live gate 1a3370d21).
 */
export function placeByCell(cell: number | null | undefined, placeOf: Place): Place {
  if (cell === null || cell === undefined) return placeOf;
  if (isOutdoorCell(cell)) return 'outdoors';
  return placeOf === 'dungeon' ? 'dungeon' : 'building';
}

async function placeNow(ctx: StepContext): Promise<{ place: Place; cell: number | null }> {
  const at = await ctx.driver.call<{ cell: number } | null>('where');
  const cell = at ? at.cell >>> 0 : null;
  return { place: placeByCell(cell, (await ctx.driver.placeOf([])).me), cell };
}

/** In a building's room: walk out through its door to the landscape cell outside (walk_to routes doorways). */
export async function walkOutOfBuilding(ctx: StepContext): Promise<{ place: Place; note: string; cell: number | null }> {
  const { driver } = ctx;
  let now = await placeNow(ctx);
  let note = '';
  if (now.place !== 'building') return { ...now, note };
  const at = await driver.call<{ x: number; y: number } | null>('where');
  for (const cell of at ? outdoorCellsAround(at) : []) {
    const w = await driver.call<AgentResult>('walkTo', [cellTarget(cell), { stopOnAggro: false }], 60_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    now = await placeNow(ctx);
    note = `walked out of the building to ${cellTarget(cell)} (${msg(w)}); `;
    if (now.place === 'outdoors') break;
  }
  return { ...now, note };
}

/** The bearings tried for open ground, in order: ahead, then the quarters, then the diagonals. */
export const OPEN_TURNS = [0, 90, 180, 270, 45, 135, 225, 315] as const;
/** The movement probe ended within 1 m of the point it was sent to: nothing in the way. */
export const probeOpen = (to: { x: number; y: number }, end: { x: number; y: number } | null): boolean => !!end && Math.hypot(end.x - to.x, end.y - to.y) < 1;

/** How far apart the points of the straight way are probed, and how near each the probe must end: a body kept off a
 * point by a stone ends about its own radius (0.48 m) off it. */
export const OPEN_POINT_M = 1, OPEN_POINT_OFF_M = 0.3;

/**
 * The first bearing (from `at`'s heading, OPEN_TURNS) with `metres` of open ground by the client's movement probe, or
 * null. The probe slides round what it meets and re-aims, so its end alone says only that a way exists: the
 * 453c026f50d4 gate ran into a standing stone 15 m along a "30 m open" way. Every metre of the line is asked for too.
 */
export async function openHeading(ctx: StepContext, metres: number, at: { x: number; y: number; heading: number }): Promise<number | null> {
  for (const turn of OPEN_TURNS) {
    const d = (at.heading + turn) % 360;
    const to = { x: at.x + metres * Math.sin(d * Math.PI / 180), y: at.y + metres * Math.cos(d * Math.PI / 180) };
    if (!probeOpen(to, await ctx.driver.call<{ x: number; y: number } | null>('probe', [to]))) continue;
    let straight = true;
    for (let m = OPEN_POINT_M; straight && m < metres; m += OPEN_POINT_M) {
      const p = { x: at.x + m * Math.sin(d * Math.PI / 180), y: at.y + m * Math.cos(d * Math.PI / 180) };
      const end = await ctx.driver.call<{ x: number; y: number } | null>('probe', [p]);
      straight = !!end && Math.hypot(end.x - p.x, end.y - p.y) <= OPEN_POINT_OFF_M;
    }
    if (straight) return d;
  }
  return null;
}

/**
 * What the kill fights with. A wielded caster makes the attack a spell (AgentApi.attack: the best War / Void attack
 * spell): kept when the character can cast one (its school trained, the mana there), else taken off and a held melee
 * weapon wielded, or bare hands (run 4: Wand wielded, War Magic untrained, "you know no attack spell you can cast").
 * The magic-mode step wields the caster again.
 */
export async function armForKill(ctx: StepContext): Promise<{ note: string } | { skip: string }> {
  const { driver } = ctx;
  const inv = await driver.call<AgentItem[]>('inventory');
  const caster = inv.find((i) => i.where === 'equipped' && ((i.itemType ?? 0) & 0x8000) !== 0);
  if (!caster) return { note: '' };
  const { spells, facts, mana } = await magicNow(ctx);
  const pick = pickCastable(spells, facts, mana, attackSpell, AT_CREATURE_PREFER);
  if (pick.spell) return { note: `with ${caster.name} wielded the attack casts ${pick.spell.name} (${pick.why})` };
  const why = noPickReason('attack spell', pick, spells, attackSpell);
  const off = await driver.call<AgentResult>('unequip', [caster.guid], 45_000);
  if (!off.ok) return { skip: `${caster.name} is wielded, so the attack is a spell, and ${why}; taking it off failed: ${msg(off)}` };
  ctx.state.unwielded = { guid: caster.guid, name: caster.name };
  const melee = inv.find((i) => i.where !== 'equipped' && ((i.itemType ?? 0) & 0x1) !== 0);
  if (melee) {
    const on = await driver.call<AgentResult>('equip', [melee.guid, null], 45_000);
    if (on.ok) return { note: `took ${caster.name} off (${why}) and wielded ${melee.name}` };
    return { note: `took ${caster.name} off (${why}); wielding ${melee.name} failed (${msg(on)}), so bare hands` };
  }
  return { note: `took ${caster.name} off (${why}); no melee weapon held, so bare hands` };
}

/** Creatures the kill step tries before an attack that never swings fails it. */
export const KILL_TRIES = 3;

export const killStep: Step = {
  id: 'kill', title: 'Kill a weak creature near the start', timeoutMs: 240_000,
  async run(ctx) {
    // Up to KILL_TRIES creatures in turn, nearest first: a creature the attack never swings at (fast run 2 of
    // 2026-11-07: a Black Rabbit 68 m off, past a fence or out of the server's reach) is passed over for the next.
    // Every creature never swinging is still a FAIL, said plainly; one that did is named in the result.
    const noSwing: string[] = [];
    const noSwingGuids: number[] = [];
    let prey: AgentObject | null = null;
    let note = '';
    let f: Awaited<ReturnType<typeof fight>> | null = null;
    let armed: { note: string } | null = null;
    let spawned: string | null = null;
    let spawns = 0;
    const spawnedGuids: number[] = [];
    // An attack given up for no swings ended with the agent's CancelAttack, which the server answers with "Action
    // cancelled!" while its run-up to the creature is still going (answersCancelAttack): expected after a give-up only.
    const gaveUp = (): Partial<StepOutcome> => (noSwing.length || f?.gaveUp ? { allowRefusal: answersCancelAttack } : {});
    for (let attempt = 0; attempt < KILL_TRIES; attempt++) {
      let found = await findPrey(ctx, noSwingGuids);
      if (!found.prey && spawns < PREY_SPAWN_TRIES && preySpawnCommand(ctx.era, ctx.admin)) {
        // --admin: nothing near is safe for the persistent character (run 14218e6444aa by Holtburg: only The
        // Chicken, which hits up to 10.5 against PREY_LIMITS' 8): spawn a weak creature in front of it, on open
        // ground; one the attack never reached is spawned once more from farther along it.
        const s = await spawnPrey(ctx, found.note, spawns++);
        if (s) { spawned = s.note; if (s.prey) { spawnedGuids.push(s.prey.guid); found = { prey: s.prey, note: s.note }; } }
      }
      if (!found.prey) {
        if (!noSwing.length) return skip(spawned ? `${found.note}; ${spawned}` : found.note, { allow: [ADMIN_SPAWN_CHATTER] });
        return fail(`ATTACK NEVER SWUNG at ${noSwing.join('; ')}, and no other creature to try (${found.note})`, gaveUp());
      }
      prey = found.prey;
      if (!armed) {
        const a = await armForKill(ctx);
        if ('skip' in a) return skip(a.skip);
        armed = a;
      }
      note = armed.note ? `${found.note}; ${armed.note}` : found.note;
      ctx.log(`   prey: ${prey.name} #${prey.guid.toString(16)} ${prey.dist.toFixed(0)} m (${note})`);
      f = await fight(ctx, prey);
      if (f.outcome === 'lost' && NO_SWINGS.test(f.detail)) {
        noSwing.push(`${prey.name} (${prey.dist.toFixed(0)} m, ${note}): ${f.detail}`);
        noSwingGuids.push(prey.guid);
        continue;
      }
      break;
    }
    if (!prey || !f) return fail('no creature was fought');
    if (f.outcome === 'lost' && NO_SWINGS.test(f.detail)) return fail(`ATTACK NEVER SWUNG at ${KILL_TRIES} creatures in turn: ${noSwing.join('; ')}`, gaveUp());
    if (f.outcome === 'dead') return fail(`died fighting ${prey.name}: ${f.detail}`, gaveUp());
    if (f.outcome === 'refused') return fail(`the attack on ${prey.name} was refused: ${f.detail}`, gaveUp());
    if (noSwing.length) note += ` (after no swings at ${noSwing.map((x) => x.split(' (')[0]).join(', ')})`;
    if (f.outcome !== 'killed') return skip(`${prey.name}: ${f.detail}`, gaveUp());
    await ctx.driver.sleep(2500);
    const c = await observe(ctx, { filter: 'corpse', radius: 40, max: 10 });
    const corpse = c.nearby.filter((x) => x.kind === 'corpse' && x.name.toLowerCase().includes(prey.name.toLowerCase())).sort((a, b) => a.dist - b.dist)[0];
    ctx.state.kill = { name: prey.name, guid: prey.guid, corpse: corpse?.guid ?? null, ...(spawnedGuids.includes(prey.guid) ? { spawned: true } : {}) };
    return ok(`killed ${prey.name} (${note}): ${f.detail}${corpse ? `; its corpse is #${corpse.guid.toString(16)}` : '; no corpse seen'}`, { screenshots: await shots(ctx, 'kill'), allow: [ADMIN_SPAWN_CHATTER], ...gaveUp() });
  },
};

export const corpseOpenStep: Step = {
  id: 'corpse-open', title: 'Open the corpse', timeoutMs: 90_000,
  async run(ctx) {
    const g = ctx.state.kill?.corpse;
    if (!g) return skip(ctx.state.kill ? 'the kill left no corpse in view' : 'nothing was killed');
    const tryOpen = async (): Promise<{ r: AgentResult; open: boolean }> => {
      const r = await ctx.driver.call<AgentResult>('use', [g, {}], 60_000);
      await ctx.driver.sleep(1500);
      const o = await observe(ctx, { max: 0 });
      return { r, open: (o.windows ?? []).some((w) => w.startsWith('Container')) };
    };
    let { r, open } = await tryOpen();
    let again = '';
    if ((!r.ok || !open) && ctx.state.kill?.spawned) {
      // The --admin prey's corpse only (a natural one fails at once): the ClassicACE gate run of 1a3370d21 got no
      // reply to its use after a first spawned rabbit the attack never reached (its run-up answered "Action
      // cancelled!"), while natural corpses there open at once, even the instant the creature dies. The cause is
      // unproven (see progress.md, 2026-12-02 GATE.dm-natural-prey); a player clicks again from beside it, and so does the step, once.
      const w = await ctx.driver.call<AgentResult>('walkTo', [g, { stopOnAggro: false }], 30_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
      again = ` (first use: ${msg(r)}; walked beside it (${msg(w)}) and used it again)`;
      ({ r, open } = await tryOpen());
    }
    const screenshots = await shots(ctx, 'corpse-open');
    if (!r.ok || !open) return fail(`use of the corpse: ${msg(r)}; container window ${open ? 'open' : 'not open'}${again}`, { screenshots });
    await ctx.driver.call('close', ['container']);
    return ok(`opened: ${msg(r)}${again}`, { screenshots });
  },
};

export const lootWalkAwayStep: Step = {
  id: 'loot-walk-away', title: 'Start looting, then walk away mid-loot', timeoutMs: 120_000,
  async run(ctx) {
    const { driver } = ctx;
    const g = ctx.state.kill?.corpse;
    if (!g) return skip('no corpse to loot');
    const loot = driver.call<AgentResult>('loot', [g, null], 90_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    await driver.sleep(1800);
    const me = await self(ctx);
    const walk = await driver.call<AgentResult>('walkTo', [awayFrom(me?.heading ?? 0, 15), { stopOnAggro: false }], 60_000);
    const l = await loot;
    if (ctx.state.kill && lootSaidEmpty(l)) ctx.state.kill.emptySeen = msg(l);
    await driver.sleep(1500);
    const o = await observe(ctx, { max: 0 });
    const still = (o.windows ?? []).filter((w) => w.startsWith('Container'));
    return ok(`loot answered "${msg(l)}"; the walk away answered "${msg(walk)}"${still.length ? '; the container window is still open 15 m away' : '; the container window closed'}`, { screenshots: await shots(ctx, 'loot-walk-away') });
  },
};

/** A loot answer that found the corpse with nothing on it (AgentApi.loot: "X is empty", "nothing left on it"). */
export const lootSaidEmpty = (r: Pick<AgentResult, 'ok' | 'message'> | null | undefined): boolean =>
  !!r?.ok && /\bis empty\b|nothing left on it/i.test(r.message);

/**
 * loot-rest's verdict on its loot answer. A corpse an earlier loot found EMPTY may be gone by now (ACE rots an empty
 * corpse 15 s on: Corpse.EmptyDecayTime; live gate 2026-12-05: "Corpse of Brown Rabbit is empty", then loot-rest's
 * "never opened" 22 s later), so its failure to open is a skip saying so. A corpse that held items and won't open still
 * fails.
 */
export function lootRestVerdict(r: Pick<AgentResult, 'ok' | 'message'>, emptySeen: string | null | undefined): { status: StepStatus; detail: string } {
  const detail = msg(r as AgentResult);
  if (r.ok || /nothing|empty|no items/i.test(r.message)) return { status: 'ok', detail };
  if (/not in view|rotted|no corpse/i.test(r.message)) return { status: 'skipped', detail };
  if (emptySeen) return { status: 'skipped', detail: `${detail} (the corpse was already empty: "${emptySeen}"; ACE rots an empty corpse after 15 s)` };
  return { status: 'fail', detail };
}

export const lootRestStep: Step = {
  id: 'loot-rest', title: 'Go back and loot each item', timeoutMs: 150_000,
  async run(ctx) {
    const g = ctx.state.kill?.corpse;
    if (!g) return skip('no corpse to loot');
    const r = await ctx.driver.call<AgentResult>('loot', [g, null], 120_000);
    const screenshots = await shots(ctx, 'loot-rest');
    await ctx.driver.call('close', ['container']).catch(() => undefined);
    const v = lootRestVerdict(r, ctx.state.kill?.emptySeen);
    return v.status === 'ok' ? ok(v.detail, { screenshots }) : v.status === 'skipped' ? skip(v.detail, { screenshots }) : fail(v.detail, { screenshots });
  },
};

const noneHeld = (ctx: StepContext, kind: SupplyKind, what = 'none held'): string =>
  `${what}${ctx.state.supplies[kind] ? ` (not bought: ${ctx.state.supplies[kind]})` : ''}`;

function useItemStep(id: string, title: string, supply: SupplyKind, kind: (i: AgentItem) => boolean, allow: RegExp): Step {
  return {
    id, title, timeoutMs: 60_000,
    async run(ctx) {
      const it = (await ctx.driver.call<AgentItem[]>('inventory')).find((i) => i.where !== 'equipped' && kind(i));
      if (!it) return skip(noneHeld(ctx, supply));
      const r = await ctx.driver.call<AgentResult>('use', [it.guid, {}], 45_000);
      await ctx.driver.sleep(1000);
      const screenshots = await shots(ctx, id);
      if (r.ok) return ok(`${it.name}: ${msg(r)}`, { screenshots, allow: [allow] });
      if (allow.test(r.message)) return ok(`${it.name}: refused as expected: ${msg(r)}`, { screenshots, allow: [allow] });
      return fail(`${it.name}: ${msg(r)}`, { screenshots, allow: [allow] });
    },
  };
}

export const readScrollStep = useItemStep('read-scroll', 'Read a scroll', 'scroll', INVENTORY_KINDS.scroll, /trained|already know|cannot learn|can't learn|not skilled|learn/i);
export const eatFoodStep = useItemStep('use-food', 'Use food', 'food', INVENTORY_KINDS.food, /full|already|don't need|no need/i);
export const healKitStep = useItemStep('use-healing-kit', 'Use a healing kit', 'kit', (i) => INVENTORY_KINDS.kit(i) && /heal/i.test(i.name), /full|already|don't need|no need|not hurt|trained/i);

/** The server's refusal of a cast for want of components (ACE YouDontHaveAllTheComponents). */
export const COMPONENTS_MISSING = /don't have all the components/i;

/**
 * The server's refusal of a cast for the character's own sake: the school untrained (the AC1999 server's "You are not
 * trained in that skill!", 2026-10-23 run 4: Flame Bolt I with War Magic untrained) or too little mana (WeenieError
 * 0x0401 "You don't have enough Mana to cast this spell.", the same run's Portal Recall at 13 mana).
 */
export const CAST_CHARACTER_CAUSE = /not trained in (that|this) skill|(don't|do not) have enough mana|not enough mana|skill is too low/i;
/** A cast that went through and missed: the skill roll fizzled it, or the target resisted. Not a refusal. */
export const CAST_MISSED = /fizzle|resist/i;

/** The magic skill a school is cast with (ACE MagicSchool to Skill; AgentApi SCHOOL_SKILL). */
export function schoolSkillName(school: string): string | null {
  const s = school.trim().toLowerCase();
  return s.startsWith('war') ? 'War Magic' : s.startsWith('life') ? 'Life Magic' : s.startsWith('creature') ? 'Creature Enchantment'
    : s.startsWith('item') ? 'Item Enchantment' : s.startsWith('void') ? 'Void Magic' : null;
}

/** Whether the character has the school trained (or specialized); null when the client lists no skills to say. */
export function schoolTrained(school: string, skills: SkillRow[]): boolean | null {
  const name = schoolSkillName(school);
  if (!name || !skills.length) return null;
  const row = skills.find((k) => k.name.replace(/\0/g, '').trim().toLowerCase() === name.toLowerCase());
  return row ? row.training !== 'untrained' : false;
}

/** A spell cast at a creature that harms it: no self spell, no buff, a creature target. */
export const atCreatureSpell = (s: AgentSpell): boolean => !s.self && !s.buff && ((s.targetType ?? 0x10) & 0x10) !== 0;
/**
 * An enchantment that goes on you: beneficial with a duration (AgentSpell.buff), cast on a creature or self-only.
 * Portal Recall is self-only and no enchantment (run 4 cast it, and nothing was then in effect); an Item Enchantment
 * (Acid Bane I: armour) goes on an item.
 */
export const selfEnchantment = (s: AgentSpell): boolean => !!s.buff && (!!s.self || ((s.targetType ?? 0x10) & 0x10) !== 0);
/** What a wielded caster's attack casts (AgentApi.attack with a wand: the best War or Void attack spell). */
export const attackSpell = (s: AgentSpell): boolean => atCreatureSpell(s) && /^(war|void)/i.test(s.school.trim());

export interface CastPick { spell: AgentSpell | null; manaCost: number | null; why: string; passed: string[] }

/**
 * Of the spells `want` admits, the one to cast: its school trained (by the character's skills), its base mana within the
 * mana you have, the schools in `prefer` order and the lowest power first. Every spell passed over says why.
 */
export function pickCastable(spells: AgentSpell[], facts: MagicFacts, manaNow: number | undefined, want: (s: AgentSpell) => boolean, prefer: RegExp[] = []): CastPick {
  const rank = (s: AgentSpell): number => { const i = prefer.findIndex((re) => re.test(s.school.trim())); return i < 0 ? prefer.length : i; };
  const cands = spells.filter(want).sort((a, b) => rank(a) - rank(b) || (a.power ?? a.level ?? 0) - (b.power ?? b.level ?? 0));
  const passed: string[] = [];
  for (const s of cands) {
    const trained = schoolTrained(s.school, facts.skills);
    if (trained === false) { passed.push(`${s.name} (${schoolSkillName(s.school) ?? s.school} untrained)`); continue; }
    const cost = facts.mana[s.id];
    if (cost !== undefined && manaNow !== undefined && cost > manaNow) { passed.push(`${s.name} (up to ${cost} mana, you have ${manaNow})`); continue; }
    const school = schoolSkillName(s.school) ?? s.school;
    return { spell: s, manaCost: cost ?? null, passed,
      why: `${school} ${trained === null ? 'training unknown (the client lists no skills)' : 'trained'}${cost !== undefined ? `, up to ${cost} mana${manaNow !== undefined ? ` of ${manaNow}` : ''}` : ''}` };
  }
  return { spell: null, manaCost: null, why: '', passed };
}

/** Why no spell was picked: the passed-over list (shortened), or that none of the kind is known. */
export function noPickReason(kind: string, pick: CastPick, spells: AgentSpell[], want: (s: AgentSpell) => boolean): string {
  if (!spells.some(want)) {
    const onItems = spells.filter((s) => s.buff && !s.self && ((s.targetType ?? 0x10) & 0x10) === 0);
    return `no ${kind} known${onItems.length ? ` (known enchantments that go on an item, not on you: ${onItems.slice(0, 3).map((s) => s.name).join(', ')}${onItems.length > 3 ? ` and ${onItems.length - 3} more` : ''})` : ''}`;
  }
  return `no ${kind} the character can cast: ${pick.passed.slice(0, 6).join('; ')}${pick.passed.length > 6 ? ` … (${pick.passed.length - 6} more)` : ''}`;
}

export type CastVerdictKind = 'landed' | 'missed' | 'components' | 'character' | 'refused';

/**
 * A cast's outcome from its reply and the lines it drew (chat, spew, refusal texts): a refusal for want of components
 * or for the character's sake (CAST_CHARACTER_CAUSE), a miss (fizzle, resist), the agent's own refusal (not ok), or
 * landed. The agent answers ok once the cast is sent, whatever the server then says (run 4's "casting Portal Recall
 * on yourself / You don't have enough Mana"), so the lines decide. Any other server refusal among them is left to
 * the step's health check, which fails it.
 */
export function castVerdict(r: AgentResult, lines: string[]): { kind: CastVerdictKind; line: string | null } {
  const all = [...r.message.split('\n'), ...lines].map((l) => l.trim()).filter(Boolean);
  const find = (re: RegExp): string | null => all.find((l) => re.test(l)) ?? null;
  const comp = find(COMPONENTS_MISSING);
  if (comp) return { kind: 'components', line: comp };
  const char = find(CAST_CHARACTER_CAUSE);
  if (char) return { kind: 'character', line: char };
  const miss = find(CAST_MISSED);
  if (!r.ok && !r.targetGone && !miss) return { kind: 'refused', line: msg(r) };
  if (miss) return { kind: 'missed', line: miss };
  return { kind: 'landed', line: null };
}

/** Lines the page drew since `before` (a peek): chat, spew and refusal texts. */
function linesSince(driver: PlaythroughDriver, before: Signals): string[] {
  const now = driver.peek();
  return [...now.chat.slice(before.chat.length), ...now.spew.slice(before.spew.length), ...now.refusals.slice(before.refusals.length).map((x) => x.text ?? '')].filter(Boolean);
}

/** One cast, judged by its reply and the lines that came with it. */
async function castJudged(ctx: StepContext, spell: AgentSpell, target: number | 'self'): Promise<{ r: AgentResult; v: ReturnType<typeof castVerdict> }> {
  const before = ctx.driver.peek();
  const r = await ctx.driver.call<AgentResult>('cast', [spell.id, target, null], 60_000);
  await ctx.driver.sleep(500);
  return { r, v: castVerdict(r, linesSince(ctx.driver, before)) };
}

/**
 * A refusal for the character's sake: a skip when the pick couldn't see it coming (no skill list, no mana cost), a FAIL
 * when the client had the school trained and the mana enough (the client's state and the server's disagree).
 */
export function characterRefusal(spell: AgentSpell, pick: CastPick, facts: MagicFacts, line: string, what: string, extra: Partial<StepOutcome> = {}): StepOutcome {
  const untrained = /not trained|skill is too low/i.test(line);
  const knew = untrained ? schoolTrained(spell.school, facts.skills) === true : pick.manaCost !== null;
  if (knew) return fail(`${what}: the server refused it ("${line}") though the client has ${untrained ? `${schoolSkillName(spell.school)} trained` : `the mana (${pick.why})`}`, extra);
  return skip(`${what}: the character can't (${untrained ? 'its school is untrained' : 'too little mana'}): "${line}"`, { ...extra, allow: [CAST_CHARACTER_CAUSE, CAST_MISSED] });
}

/** Spells, skills, mana: what a magic step picks by. */
async function magicNow(ctx: StepContext): Promise<{ spells: AgentSpell[]; facts: MagicFacts; mana: number | undefined }> {
  const spells = await spellsKnown(ctx);
  const facts = await ctx.driver.magicFacts(spells.map((s) => s.id));
  const me = await self(ctx);
  return { spells, facts, mana: me?.mana?.cur };
}

/**
 * A caster with no magic of its own: no workmanship (a loot-made item has one) and no mana, so it has no Arcane Lore
 * activation requirement (ItemDifficulty) a new character can fall short of. The full run of 2026-11-07 wielded a looted
 * Wand on ClassicACE (the 2472 class, but loot-mutated: ItemDifficulty 23, spellcraft 21) and the server answered "Your
 * Arcane Lore is too low to use that item's magic." The admin prep's world-default Wand (ACE-World and ClassicACE's 2472
 * carry no ItemDifficulty or spells; the AC1999 world's likewise) is the one a new player would hold.
 */
export const plainCaster = (i: Pick<AgentItem, 'itemType' | 'workmanship' | 'mana'>): boolean =>
  ((i.itemType ?? 0) & 0x8000) !== 0 && !(i.workmanship && i.workmanship > 0) && !((i.mana?.max ?? 0) > 0);

/** The caster magic mode wields: a plain one (worn first), else any (the old way, when no plain one is held). */
export function pickCaster(inv: AgentItem[]): AgentItem | undefined {
  const casters = inv.filter((i) => ((i.itemType ?? 0) & 0x8000) !== 0);
  const plain = casters.filter(plainCaster);
  return plain.find((i) => i.where === 'equipped') ?? plain[0] ?? casters.find((i) => i.where === 'equipped') ?? casters[0];
}

export const magicModeStep: Step = {
  id: 'magic-mode', title: 'Enter magic mode with a held caster', timeoutMs: 90_000,
  async run(ctx) {
    const { driver } = ctx;
    const caster = pickCaster(await driver.call<AgentItem[]>('inventory'));
    if (!caster) return skip(noneHeld(ctx, 'caster', 'no caster (wand, staff, orb) held'));
    let again = '';
    if (caster.where !== 'equipped') {
      const e = await driver.call<AgentResult>('equip', [caster.guid, null], 45_000);
      if (!e.ok) return fail(`equipping ${caster.name}${ctx.state.unwielded?.guid === caster.guid ? ' again after the kill' : ''}: ${msg(e)}`);
      if (ctx.state.unwielded?.guid === caster.guid) { again = ' again (the kill step took it off)'; ctx.state.unwielded = null; }
    }
    ctx.state.caster = { guid: caster.guid, name: caster.name };
    const m = await driver.call<AgentResult>('combatMode', ['magic']);
    for (let i = 0; i < 10; i++) { await driver.sleep(500); if ((await self(ctx))?.combatMode === 'magic') break; }
    const me = await self(ctx);
    const screenshots = await shots(ctx, 'magic-mode');
    if (me?.combatMode !== 'magic') return fail(`asked for magic mode (${msg(m)}), and the mode is ${me?.combatMode}`, { screenshots });
    return ok(`${caster.name} wielded${again}; in magic mode`, { screenshots });
  },
};

const spellsKnown = (ctx: StepContext): Promise<AgentSpell[]> => ctx.driver.call<AgentSpell[]>('spells', ['', 400]);

/** At a creature: War first (a bolt), then Void, Life, then Creature (a debuff). */
export const AT_CREATURE_PREFER = [/^war/i, /^void/i, /^life/i, /^creature/i];
/** On yourself: Creature (Strength Self I and kin), then Life (Armor Self I). */
export const SELF_PREFER = [/^creature/i, /^life/i];

export const castAtCreatureStep: Step = {
  id: 'cast-creature', title: 'Select a spell and cast it at a creature', timeoutMs: 240_000,
  async run(ctx) {
    if (!ctx.state.caster) return skip('not in magic mode (no caster)');
    const { spells, facts, mana } = await magicNow(ctx);
    const pick = pickCastable(spells, facts, mana, atCreatureSpell, AT_CREATURE_PREFER);
    const spell = pick.spell;
    if (!spell) return skip(noPickReason('spell cast at a creature', pick, spells, atCreatureSpell));
    const { prey, note } = await findPrey(ctx, ctx.state.kill ? [ctx.state.kill.guid] : []);
    if (!prey) return skip(note);
    // Into the spell's reach first, as a player walks up (the DM run cast from 45.6 m with a 33.5 m reach).
    let walked = '';
    if (spell.range && prey.dist > spell.range - 2) {
      const within = Math.max(4, Math.floor(spell.range - 4));
      const w = await ctx.driver.call<AgentResult>('walkTo', [prey.guid, { within, stopOnAggro: false }], 90_000);
      walked = ` (walked within ${within} m first: ${msg(w)})`;
    }
    const { r, v } = await castJudged(ctx, spell, prey.guid);
    const screenshots = await shots(ctx, 'cast-creature');
    const what = `${spell.name} (${pick.why}) at ${prey.name}${walked}`;
    if (v.kind === 'components') {
      // Expected for a character with no components (the Dark Majesty run's); with components held, a real refusal.
      const held = (await ctx.driver.call<AgentItem[]>('inventory')).filter((i) => INVENTORY_KINDS.component(i));
      if (!held.length) return skip(`${spell.name}: the server wants components and the character holds none${walked}: ${msg(r)}`, { screenshots, allow: [CAST_MISSED, COMPONENTS_MISSING] });
      return fail(`${spell.name} at ${prey.name}: refused for components while holding ${held.map((i) => i.name).join(', ')}${walked}: ${msg(r)}`, { screenshots, allow: [CAST_MISSED] });
    }
    if (v.kind === 'character') return characterRefusal(spell, pick, facts, v.line!, what, { screenshots });
    if (v.kind === 'refused') return fail(`${what}: ${v.line}`, { screenshots, allow: [CAST_MISSED] });
    // The creature comes at you now: finish it (a wand in hand, the attack casts).
    const f = await fight(ctx, prey);
    const gaveUp = f.gaveUp ? { allowRefusal: answersCancelAttack } : {};
    if (f.outcome === 'dead') return fail(`died fighting ${prey.name} after the cast: ${f.detail}`, { screenshots, allow: [CAST_MISSED], ...gaveUp });
    return ok(`${what} (${note}): ${msg(r)}${v.kind === 'missed' ? ` (${v.line})` : ''}; then ${f.outcome}: ${f.detail}`, { screenshots, allow: [CAST_MISSED], ...gaveUp });
  },
};

/** Casts at yourself before giving up on fizzles (each needs the mana again). */
export const SELF_CAST_TRIES = 3;

export const castAtSelfStep: Step = {
  id: 'cast-self', title: 'Cast an enchantment on yourself', timeoutMs: 120_000,
  async run(ctx) {
    if (!ctx.state.caster) return skip('not in magic mode (no caster)');
    const { spells, facts, mana } = await magicNow(ctx);
    const pick = pickCastable(spells, facts, mana, selfEnchantment, SELF_PREFER);
    const spell = pick.spell;
    if (!spell) { await ctx.driver.call('combatMode', ['peace']); return skip(noPickReason('enchantment that goes on you', pick, spells, selfEnchantment)); }
    const what = `${spell.name} (${pick.why})`;
    const said: string[] = [];
    let last: { r: AgentResult; v: ReturnType<typeof castVerdict> } | null = null;
    for (let i = 0; i < SELF_CAST_TRIES; i++) {
      last = await castJudged(ctx, spell, 'self');
      said.push(msg(last.r));
      if (last.v.kind !== 'missed') break;
      const left = (await self(ctx))?.mana?.cur;
      if (pick.manaCost !== null && left !== undefined && left < pick.manaCost) break;
      await ctx.driver.sleep(1000);
    }
    const screenshots = await shots(ctx, 'cast-self');
    await ctx.driver.call('combatMode', ['peace']);
    const { v } = last!;
    const allow = [CAST_MISSED];
    if (v.kind === 'components') {
      const held = (await ctx.driver.call<AgentItem[]>('inventory')).filter((i) => INVENTORY_KINDS.component(i));
      if (!held.length) return skip(`${spell.name}: the server wants components and the character holds none: ${said.join(' | ')}`, { screenshots, allow: [CAST_MISSED, COMPONENTS_MISSING] });
      return fail(`${spell.name}: refused for components while holding ${held.map((i) => i.name).join(', ')}: ${said.join(' | ')}`, { screenshots, allow });
    }
    if (v.kind === 'character') return characterRefusal(spell, pick, facts, v.line!, what, { screenshots });
    if (v.kind === 'refused') return fail(`${what}: ${v.line}`, { screenshots, allow });
    // Fizzled every time: nothing is in effect, so the effects panel's indicator stays unlit. The roll's, not the client's.
    if (v.kind === 'missed') return skip(`${what}: missed ${said.length} time${said.length === 1 ? '' : 's'} (${v.line}), so nothing is in effect: ${said.join(' | ')}`, { screenshots, allow });
    return ok(`${what}: ${said.join(' | ')}`, { screenshots, allow });
  },
};

// ── --admin prep ────────────────────────────────────────────────────────────

/**
 * What --admin types into the chat box before the first hour (AC1999 server admin commands, ClientCommands.cpp,
 * ADMIN_ACCESS; a player account gets "Unknown command!"): 74 component types x 5 (@spellcomps [types] [amount], which
 * answers "Spawned N spell component types …") and a Wand (@spawnwcidinv 2472, the 1999 world's "02472 Wand"), which
 * answers nothing when it works: a new caster in the pack says so.
 */
export interface AdminPrepCommand {
  text: string;
  /** How it shows it worked: a chat line, a new caster in the pack, or any new item in the pack. */
  done: RegExp | 'new-caster' | 'new-items';
  why: string;
  /**
   * What "Unknown command" means on this server. AC1999 says it to a player account for every admin command, so it
   * means "not an admin" (fail). ACE says it only for a command the server doesn't have (GameActionTalk
   * CommandHandlerResponse.InvalidCommand; a player without the access level gets silence), so it means "this
   * server has none": skip that command, saying so.
   */
  unknown: 'not-admin' | 'missing';
}

/** The steps the --admin prep supplies (its components, wand and trained schools): it runs when one of them does. */
export const ADMIN_PREP_FOR = ['magic-mode', 'cast-creature', 'cast-self', 'panel-effects'] as const;

/** ITEM_TYPE TYPE_SPELL_COMPONENTS (ACE ItemType.SpellComponents). */
export const TYPE_SPELL_COMPONENTS = 0x1000;
/** Component stacks held that make the prep's component command unneeded (it is not typed again: no pile-up across runs). */
export const ENOUGH_COMPONENTS = 10;

export const ADMIN_PREP_COMMANDS: ReadonlyArray<AdminPrepCommand> = [
  { text: '@spellcomps 74 5', done: /^Spawned \d+ spell component types/i, why: 'spell components for the casts', unknown: 'not-admin' },
  { text: '@spawnwcidinv 2472', done: 'new-caster', why: 'a Wand to cast with', unknown: 'not-admin' },
];

/**
 * ACE and ClassicACE (the live gate's first fast run, 2026-11-07: AC1999's @spellcomps answered "Unknown command:
 * spellcomps" there): @comps (DeveloperCommands.HandleComps: one of each spell component, silently) and @ci 2472
 * (AdminCommands.HandleCI; ACE-World's "02472 Wand").
 */
export const ACE_ADMIN_PREP_COMMANDS: ReadonlyArray<AdminPrepCommand> = [
  { text: '@comps', done: 'new-items', why: 'spell components for the casts', unknown: 'missing' },
  { text: '@ci 2472', done: 'new-caster', why: 'a Wand to cast with', unknown: 'missing' },
];

/** The era's admin prep commands. */
export const adminPrepCommands = (era: EraPlan): ReadonlyArray<AdminPrepCommand> => (era.key === 'ac1999-retail' ? ADMIN_PREP_COMMANDS : ACE_ADMIN_PREP_COMMANDS);

/** A server's no to an admin command from a player account. */
const NOT_ADMIN = /unknown command|not a valid command|access|not authori[sz]ed|permission|privilege|couldn't find that to spawn|can't be spawned/i;

/**
 * The schools to train for the magic steps: per step (a cast at a creature, an enchantment on you), when no spell it
 * would pick has its school trained, the preferred school of the known spells of its kind. Empty when the skills are
 * unknown or every step already has one.
 */
export function schoolsToTrain(spells: AgentSpell[], skills: SkillRow[]): string[] {
  if (!skills.length) return [];
  const out: string[] = [];
  for (const [want, prefer] of [[atCreatureSpell, AT_CREATURE_PREFER], [selfEnchantment, SELF_PREFER]] as const) {
    const kind = spells.filter(want);
    if (!kind.length || kind.some((s) => schoolTrained(s.school, skills) === true)) continue;
    const pick = pickCastable(kind, { skills: [], mana: {} }, undefined, () => true, [...prefer]).spell;
    const name = pick ? schoolSkillName(pick.school) : null;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Type one admin prep command (not when what it gives is already held) and wait for what it does: what to say, or why it failed. */
async function typePrepCommand(ctx: StepContext, c: AdminPrepCommand): Promise<{ said: string } | { failed: string }> {
  const { driver } = ctx;
  const all = async (): Promise<AgentItem[]> => driver.call<AgentItem[]>('inventory');
  const casters = async (): Promise<AgentItem[]> => (await all()).filter((i) => ((i.itemType ?? 0) & 0x8000) !== 0);
  // Already held from an earlier run: not spawned again (the character carries what it spawned between runs).
  if (c.why.startsWith('spell components')) {
    const comps = (await all()).filter((i) => ((i.itemType ?? 0) & TYPE_SPELL_COMPONENTS) !== 0).length;
    if (comps >= ENOUGH_COMPONENTS) return { said: `${c.text}: not typed, ${comps} component stacks already held` };
  }
  if (c.done === 'new-caster') {
    // Only a plain caster counts (a looted one can need more Arcane Lore than the character has).
    const held = (await casters()).filter(plainCaster);
    if (held.length) return { said: `${c.text}: not typed, ${held[0].name} already held` };
  }
  const before = driver.peek().chat.length;
  const had = c.done === 'new-caster' ? new Set((await casters()).map((i) => i.guid)) : c.done === 'new-items' ? new Set((await all()).map((i) => i.guid)) : null;
  await driver.chat(c.text);
  let reply: string[] = [];
  let yes: string | null = null;
  for (let i = 0; i < 12 && !yes && !reply.some((l) => NOT_ADMIN.test(l)); i++) {
    await driver.sleep(500);
    reply = driver.peek().chat.slice(before).filter((l) => !/^you (say|tell)\b/i.test(l));
    if (c.done === 'new-caster') {
      const got = (await casters()).find((x) => !had!.has(x.guid));
      if (got) yes = `${got.name} #${got.guid.toString(16)} in the pack`;
    } else if (c.done === 'new-items') {
      const got = (await all()).filter((x) => !had!.has(x.guid));
      if (got.length) yes = `${got.length} new item(s) in the pack (${got.slice(0, 3).map((x) => x.name).join(', ')}${got.length > 3 ? ', …' : ''})`;
    } else {
      const done = c.done;
      const line = reply.find((l) => done.test(l));
      if (line) yes = `"${line}"`;
    }
  }
  const no = reply.find((l) => NOT_ADMIN.test(l));
  if (no && c.unknown === 'missing' && UNKNOWN_COMMAND.test(no)) return { said: `${c.text}: skipped, this server has no such command ("${no}")` };
  if (no) return { failed: `${c.text} (${c.why}): "${no}": --admin needs an admin test account` };
  if (!yes) return { failed: `${c.text} (${c.why}): nothing came of it within 6 s${reply.length ? ` ("${reply[0]}")` : ''} (--admin needs an admin test account)` };
  return { said: `${c.text}: ${yes}` };
}

/** --admin: a plain caster in hand, spawned with the era's prep command when none is held (a death can drop it). */
export async function holdPlainCaster(ctx: StepContext): Promise<{ note: string } | { failed: string }> {
  const { driver } = ctx;
  const cmd = adminPrepCommands(ctx.era).find((c) => c.done === 'new-caster')!;
  const got = await typePrepCommand(ctx, cmd);
  if ('failed' in got) return got;
  const caster = pickCaster(await driver.call<AgentItem[]>('inventory'));
  if (!caster) return { failed: `no caster held (${got.said})` };
  if (caster.where !== 'equipped') {
    const e = await driver.call<AgentResult>('equip', [caster.guid, null], 45_000);
    if (!e.ok) return { failed: `equipping ${caster.name}: ${msg(e)}` };
  }
  return { note: `${caster.name} wielded` };
}

export const adminPrepStep: Step = {
  id: 'admin-prep', title: 'Admin prep: components, a wand, the magic schools trained (--admin)', timeoutMs: 90_000, withOnly: ADMIN_PREP_FOR,
  async run(ctx) {
    const { driver } = ctx;
    const said: string[] = [];
    for (const c of adminPrepCommands(ctx.era)) {
      const r = await typePrepCommand(ctx, c);
      if ('failed' in r) return fail(r.failed, { allow: [/[\s\S]*/] });
      said.push(r.said);
    }
    const spells = await spellsKnown(ctx);
    const { skills } = await driver.magicFacts([]);
    const trained: string[] = [];
    for (const school of schoolsToTrain(spells, skills)) {
      const r = await driver.call<AgentResult>('trainSkill', [school]);
      trained.push(`${school}: ${r.ok ? 'trained' : 'not trained'} (${msg(r)})`);
    }
    const why = !skills.length ? 'the client lists no skills, so none trained' : trained.length ? `trained with credits: ${trained.join('; ')}` : 'the magic steps\' schools are already trained';
    return ok(`${said.join('; ')}; ${why}`, { allow: [/[\s\S]*/] });
  },
};

// ── Admin home: the persistent gate character brought back to town (--admin) ──

/**
 * The live gate plays one persistent character per era (+Firsthour Dvyme on lgateeor), and where it ends a run is
 * where the next one starts. Through November 2026 the end-of-retail character sat in a dungeon (0x01D20291, Dread
 * Mu-miyah about) and every gate run skipped vendor-buy, vendor-sell, kill, corpse-open and running-jump-coast
 * ("no vendor within 400 m", "the character is in a dungeon") without failing anything. tools/probe-ledge-drop.ts
 * teleports these same accounts into Mountain Keep and sends them home only when it gets to its end.
 *
 * So with --admin, right after entering the world, an ACE-family era's character that is in a dungeon cell, or (where
 * the era's world data places its vendors) farther than HOME_VENDOR_M from any general goods vendor, is sent home with
 * the era's admin teleport (LEDGE_ERAS home: ACE / ClassicACE `@telepoi Holtburg`, AdminCommands.HandleTeleportPoi,
 * AccessLevel.Developer; live-gate.sh ensure_admin makes the gate's accounts admins). Holtburg has the general vendors
 * the vendor steps walk to and the weak creatures the kill step picks. Nothing is typed when it is home.
 */
export const HOME_VENDOR_M = 600;
/** Health below this fraction of its max at the start gets the era's admin heal (the kill step backs off below half). */
export const HOME_HEAL_BELOW = 0.9;

export interface HomeFacts {
  /** Where the player is (placeOf: an EnvCell without SeenOutside is a dungeon). */
  place: Place;
  /** The player's cell (AgentApi where), for the log. */
  cell: number | null;
  /** Distance to the nearest general goods vendor in the era's world data within HOME_VENDOR_M (null: none, or no data). */
  generalVendorM: number | null;
  /** The era's world data lists its vendors (loadVendorSpots), so a missing one means "far from any town". */
  vendorData: boolean;
  /** Health as a fraction of its max (null: unknown). */
  health: number | null;
  /** Pyreals held (AgentSelf pyreals; absent / null: unknown). */
  pyreals?: number | null;
}

export interface HomePlan {
  /** The teleport to type, or null (home already, or the era has none). */
  teleport: string | null;
  /** The heal to type after it, or null. */
  heal: string | null;
  /** The pyreal top-up to type, or null (enough held, unknown, or the era has no spawn). */
  money?: string | null;
  why: string;
}

/**
 * Pyreals under this get a top-up of HOME_PYREALS_TOPUP (`@ci 273 <n>`, Pyreal, wcid 273 in both ACE worlds): run
 * 14218e6444aa's ClassicACE character had 4, and vendor-buy skipped ("sells nothing 4 pyreals pay for").
 */
export const HOME_MIN_PYREALS = 100;
export const HOME_PYREALS_TOPUP = 500;
export const PYREAL_WCID = 273;

/**
 * The era's admin teleport home, or null. AC1999 is left alone: its gate character has not been seen drifting, and
 * the AC1999 server's `@teletown` answer and access have not been checked in a live run.
 */
export function homeCommand(era: EraPlan): string | null {
  if (era.key === 'ac1999-retail') return null;
  return LEDGE_ERAS[era.key]?.home ?? null;
}

/** The era's admin heal (the last of LedgeEra.safety: `@heal`, ClassicACE `@setvital health +99999`), or null. */
export function healCommand(era: EraPlan): string | null {
  return era.key === 'ac1999-retail' ? null : LEDGE_ERAS[era.key]?.safety(null).at(-1) ?? null;
}

const cellText = (c: number | null): string => (c === null ? 'cell unknown' : `cell 0x${(c >>> 0).toString(16).toUpperCase().padStart(8, '0')}`);

/** Whether the persistent character must be sent home, with which command, and why (pure: tests/verify-playthrough-admin-home.ts). */
export function planHomeReturn(era: EraPlan, f: HomeFacts): HomePlan {
  const cmd = homeCommand(era);
  if (!cmd) return { teleport: null, heal: null, why: `no admin teleport home in ${era.key}: left where it is (${f.place}, ${cellText(f.cell)})` };
  const heal = f.health !== null && f.health < HOME_HEAL_BELOW ? healCommand(era) : null;
  const spawn = adminSpawn(era);
  const money = spawn && f.pyreals !== undefined && f.pyreals !== null && f.pyreals < HOME_MIN_PYREALS ? spawn.inPack(PYREAL_WCID, HOME_PYREALS_TOPUP) : null;
  const healWhy = (heal ? `; health ${Math.round(f.health! * 100)}%, so ${heal}` : '') + (money ? `; ${f.pyreals} pyreals, so ${money}` : '');
  if (f.place === 'dungeon') return { teleport: cmd, heal, money, why: `in a dungeon (${cellText(f.cell)}): ${cmd}${healWhy}` };
  if (f.vendorData && f.generalVendorM === null) {
    return { teleport: cmd, heal, money, why: `no general vendor within ${HOME_VENDOR_M} m in the world data (${f.place}, ${cellText(f.cell)}): ${cmd}${healWhy}` };
  }
  const near = f.generalVendorM !== null ? `a general vendor ${f.generalVendorM.toFixed(0)} m off` : 'no vendor data, not in a dungeon';
  return { teleport: null, heal, money, why: `home already (${f.place}, ${cellText(f.cell)}, ${near}): nothing typed${healWhy}` };
}

async function homeFacts(ctx: StepContext): Promise<HomeFacts> {
  const { driver } = ctx;
  const at = await driver.call<{ x: number; y: number; cell: number } | null>('where');
  const place = (await driver.placeOf([])).me;
  const gen = nearestVendorSpot(ctx.vendorSpots ?? null, at, HOME_VENDOR_M, true);
  return { place, cell: at ? at.cell >>> 0 : null, generalVendorM: gen ? gen.dist : null, vendorData: !!ctx.vendorSpots?.length, health: (await driver.probe()).health,
    pyreals: (await self(ctx).catch(() => null))?.pyreals ?? null };
}

export const adminHomeStep: Step = {
  id: 'admin-home', title: 'Admin home: a gate character left in a dungeon or far from town is teleported back (--admin)', timeoutMs: 120_000, withOnly: true,
  async run(ctx) {
    const { driver } = ctx;
    const before = await homeFacts(ctx);
    const plan = planHomeReturn(ctx.era, before);
    ctx.log(`   home: ${plan.why}`);
    const said: string[] = [plan.why];
    if (plan.teleport) {
      const chatFrom = driver.peek().chat.length;
      await driver.chat(plan.teleport);
      // Portal space, then the world in another cell that is not a dungeon's.
      const end = driver.now() + 90_000;
      let after: HomeFacts | null = null;
      let sawPortal = false;
      while (driver.now() < end) {
        await driver.sleep(1000);
        const no = driver.peek().chat.slice(chatFrom).find((l) => NOT_ADMIN.test(l) || /not found/i.test(l));
        if (no) return fail(`${plan.why}; the server said "${no}" (--admin needs an admin test account)`, { allow: [/[\s\S]*/] });
        const p = await driver.probe();
        if (p.screen === 'portal-space') { sawPortal = true; continue; }
        if (p.screen !== 'world') continue;
        const f = await homeFacts(ctx);
        if (f.cell !== null && f.cell !== before.cell && f.place !== 'dungeon') { after = f; break; }
      }
      if (!after) {
        const reply = driver.peek().chat.slice(chatFrom).filter((l) => !/^you (say|tell)\b/i.test(l));
        return fail(`${plan.why}; still not home 90 s later${reply.length ? ` ("${reply[0]}")` : ''}: the vendor, kill and relog steps would run in the wrong place`, { allow: [/[\s\S]*/] });
      }
      await driver.sleep(3000); // the town's objects stream in
      const arrived = `arrived${sawPortal ? ' through portal space' : ''}: ${after.place}, ${cellText(after.cell)}${after.generalVendorM !== null ? `, a general vendor ${after.generalVendorM.toFixed(0)} m off` : ''}`;
      ctx.log(`   home: ${arrived}`);
      said.push(arrived);
    }
    if (plan.heal) {
      await driver.chat(plan.heal);
      await driver.sleep(1500);
      const h = (await driver.probe()).health;
      said.push(`${plan.heal}: health now ${h === null ? 'unknown' : `${Math.round(h * 100)}%`}`);
    }
    if (plan.money) {
      await driver.chat(plan.money);
      let now: number | null = null;
      for (let i = 0; i < 10; i++) {
        await driver.sleep(500);
        now = (await self(ctx).catch(() => null))?.pyreals ?? null;
        if (now !== null && now >= HOME_MIN_PYREALS) break;
      }
      said.push(`${plan.money}: ${now === null ? 'pyreals unknown' : `${now} pyreals now`}`);
    }
    return ok(said.join('; '), { allow: [/[\s\S]*/] });
  },
};

/** An NPC's no to a gift. */
const GIVE_REFUSED = /doesn't know what to do with that|not interested|doesn't want|does not want|won't accept|refus|can't be given|cannot be given|does not accept|isn't interested|no use for|hands? it back|gives? it back|action cancelled/i;
/** The NPC mid-emote (another player's gift): fine once the give went through (the agent tries again after 3 s), a failure otherwise. */
const GIVE_BUSY_FIRST = /too busy to accept gifts/i;

/**
 * Items worth trying to give: not worn or wielded, not attuned, worth something (a value-0 item is usually a quest or
 * starter item the server won't let go of: the 1999 Welcome Letter, "can't be given", WeenieError 0x3EF), and not a
 * kind a player keeps or this run still needs (money, packs, keys, components, writables, kits, casters, weapons).
 * Cheapest first.
 */
export function giveCandidates(inv: AgentItem[]): AgentItem[] {
  const keep = (i: AgentItem): boolean => i.where === 'equipped' || i.attuned === true || (i.value ?? 0) <= 0
    || INVENTORY_KINDS.money(i) || INVENTORY_KINDS.pack(i) || INVENTORY_KINDS.key(i) || INVENTORY_KINDS.weapon(i)
    || INVENTORY_KINDS.component(i) || ((i.itemType ?? 0) & 0x2000) !== 0 || INVENTORY_KINDS.kit(i);
  return inv.filter((i) => !keep(i)).sort((a, b) => (a.value ?? 0) - (b.value ?? 0));
}

/** The server's no to the item itself (try another), as against the NPC's no to a gift it could take. */
const NOT_GIVEABLE = /can't be given|cannot be given/i;
/** The NPC's own no to a gift (ACE WeenieError TradeAiDoesntWant 0x046A, AC1999 the same text). */
const NPC_TURNED_DOWN = /doesn't know what to do with that|is not accepting gifts|cowers from you/i;
/** A give stopped on its way to the recipient by something attacking you (AgentApi walkTo / walkWithin). */
const GIVE_UNDER_ATTACK = /you're under attack|you're losing health/i;

/**
 * One give, and when a monster stopped its walk to the recipient (the Dark Majesty run's Chick on the way to a
 * Sentry 44 m off, 2026-12-06), the monster fought first and the give made once more. `skip` when the fight didn't end
 * it, or the retry was stopped the same way: the step can't say whether the give works. Any other answer is the give's.
 */
export async function giveDefended(ctx: StepContext, item: number, npc: number, amount: number | null): Promise<{ r: AgentResult; note: string; gaveUp?: boolean } | { skip: string; gaveUp?: boolean }> {
  const give = (): Promise<AgentResult> => ctx.driver.call<AgentResult>('give', [item, npc, amount], 90_000);
  const first = await give();
  if (first.ok || !(first.attacked === true || GIVE_UNDER_ATTACK.test(first.message))) return { r: first, note: '' };
  const on = (await observe(ctx, { filter: 'monster', radius: 40, max: 20 })).nearby
    .filter((x) => x.kind === 'monster' && (x.attackingYou ?? 0) > 0).sort((a, b) => a.dist - b.dist);
  const target = on[0] ?? (await observe(ctx, { filter: 'monster', radius: 10, max: 5 })).nearby.filter((x) => x.kind === 'monster').sort((a, b) => a.dist - b.dist)[0];
  if (!target) {
    const again = await give();
    if (!again.ok && (again.attacked === true || GIVE_UNDER_ATTACK.test(again.message))) return { skip: `the give was stopped twice by attacks, and no attacker is in view to fight: ${msg(first)}; then: ${msg(again)}` };
    return { r: again, note: ` (the first give was stopped by an attack with nobody in view after: ${msg(first)})` };
  }
  const f = await fight(ctx, target, 60_000);
  if (f.outcome !== 'killed') return { skip: `a ${target.name} attacked on the way to the recipient (${msg(first)}), and fighting it ended ${f.outcome}: ${f.detail}`, gaveUp: f.gaveUp };
  const again = await give();
  if (!again.ok && (again.attacked === true || GIVE_UNDER_ATTACK.test(again.message))) return { skip: `attacked on the way to the recipient twice: ${msg(first)}; after killing ${target.name}: ${msg(again)}` };
  return { r: again, note: ` (the first give was stopped by ${target.name}, killed before giving again: ${msg(first)})` };
}

/**
 * What each NPC takes, from the era's world data: an NPC's Give emotes (weenie_properties_emote category 6, ACE
 * EmoteCategory.Give) name the item classes it accepts (EmoteManager: a give whose item has a Give emote goes through;
 * any other is refused). Map of NPC name (lower case) → accepted weenie class ids.
 */
export type GiveTables = Map<string, Set<number>>;

/** A weenie SQL file's name (PropertyString 1), or null. */
export function weenieSqlName(text: string): string | null {
  return /\(\d+, *1, *'((?:[^'\\]|\\.|'')*)'\)/.exec(/INSERT INTO `weenie_properties_string`[\s\S]*?;\s*(?:\n|$)/.exec(text)?.[0] ?? '')?.[1]?.replace(/\\'|''/g, "'") ?? null;
}

export function parseGiveTable(text: string): { name: string; accepts: number[] } | null {
  if (!text.includes('/* Give */')) return null;
  const name = weenieSqlName(text);
  if (!name) return null;
  const accepts = [...text.matchAll(/\(\d+,\s*6 \/\* Give \*\/,\s*[\d.]+,\s*(\d+)/g)].map((m) => Number(m[1]));
  return accepts.length ? { name, accepts } : null;
}

/**
 * Per NPC name, the items EVERY weenie of that name takes. The client doesn't tell the play-through which weenie class an
 * NPC is, and a name is shared: Holtburg's Training Master doesn't take the Calling Stone another Training Master's Give
 * emote names (fast run 4, 2026-11-07: "Training Master doesn't know what to do with that.", ACE
 * GiveObjectToNPC → HasGiveOrRefuseEmoteForItem found no Give emote for the item's class: TradeAiDoesntWant). A name
 * one of whose weenies has no Give emote at all takes nothing for sure.
 */
export function giveTablesFrom(files: Array<{ name: string; accepts: number[] }>): GiveTables {
  const m: GiveTables = new Map();
  for (const f of files) {
    const k = f.name.toLowerCase();
    const prev = m.get(k);
    m.set(k, prev ? new Set(f.accepts.filter((w) => prev.has(w))) : new Set(f.accepts));
  }
  for (const [k, v] of m) if (!v.size) m.delete(k);
  return m;
}

export function loadGiveTables(era: EraPlan, roots: string[]): GiveTables | null {
  if (!era.worldCore) return null;
  for (const root of roots) {
    const dir = join(root, era.worldCore, '9 WeenieDefaults/SQL');
    if (!existsSync(dir)) continue;
    // Every named weenie (an NPC with no Give emote counts: it takes nothing), then per name what all of them take.
    const files: Array<{ name: string; accepts: number[] }> = [];
    for (const f of sqlFiles(dir)) {
      const text = readFileSync(f, 'utf8');
      const t = parseGiveTable(text);
      if (t) { files.push(t); continue; }
      const name = weenieSqlName(text);
      if (name) files.push({ name, accepts: [] });
    }
    return giveTablesFrom(files);
  }
  return null;
}

/** An NPC near and an item held that its Give emotes accept, or null. */
export function acceptedGift(npcs: AgentObject[], inv: AgentItem[], tables: GiveTables | null | undefined): { npc: AgentObject; item: AgentItem } | null {
  if (!tables) return null;
  for (const npc of [...npcs].sort((a, b) => a.dist - b.dist)) {
    const takes = tables.get(npc.name.toLowerCase());
    const item = takes && inv.find((i) => i.where !== 'equipped' && !i.attuned && i.wcid !== undefined && takes.has(i.wcid));
    if (item) return { npc, item };
  }
  return null;
}

export const giveStep: Step = {
  // Room for a give (80 s at most), a fight with whatever stopped it (60 s) and the give again.
  id: 'give-npc', title: 'Give an item to an NPC', timeoutMs: 300_000,
  async run(ctx) {
    const o = await observe(ctx, { filter: 'npc', radius: 80, max: 20 });
    const near = o.nearby.filter((x) => x.kind === 'npc');
    // Only real NPCs: a creature, not a player, not attackable (the EoR run gave to a Fletching Forge, the DM run to a
    // Tusker Shrine Statue: both answered "doesn't know what to do with that").
    const creatures = new Set(near.length ? await ctx.driver.npcCreatures(near.map((x) => x.guid)) : []);
    const npcs = near.filter((x) => creatures.has(x.guid)).sort((a, b) => a.dist - b.dist);
    if (!npcs.length) return skip(`no NPC creature within 80 m${near.length ? ` (passed over, not creatures: ${near.map((x) => x.name).join(', ')})` : ''}`);
    const inv = await ctx.driver.call<AgentItem[]>('inventory');
    // Something an NPC here takes, by the world data's Give emotes: the gift a quest would make.
    const match = acceptedGift(npcs, inv, ctx.giveTables);
    if (match) {
      // One of a stack (a beggar takes a Pyreal: never the whole purse).
      const g = await giveDefended(ctx, match.item.guid, match.npc.guid, (match.item.stack ?? 1) > 1 ? 1 : null);
      const screenshots = await shots(ctx, 'give-npc');
      if ('skip' in g) return skip(g.skip, { screenshots, allow: [GIVE_REFUSED], ...(g.gaveUp ? { allowRefusal: answersCancelAttack } : {}) });
      const { r, note } = g;
      if (r.ok) return ok(`gave ${match.item.name} to ${match.npc.name}, who takes it (a Give emote in the world data): ${msg(r)}${note}`, { screenshots, allow: [GIVE_REFUSED, GIVE_BUSY_FIRST] });
      return fail(`${match.npc.name} has a Give emote for ${match.item.name}, but the give answered: ${msg(r)}${note}`, { screenshots, allow: [GIVE_REFUSED] });
    }
    const npc = npcs[0];
    // Attuned (PropertyInt 114) travels only in an appraisal: examine the candidates first, as a player would, so one the
    // server won't let go of (the 1999 Calling Stone, Welcome Letter: "can't be given") is left out.
    for (const it of giveCandidates(inv).filter((i) => !i.appraised).slice(0, 5)) {
      await ctx.driver.call('appraise', [it.guid], 20_000).catch(() => undefined);
    }
    await ctx.driver.call('close', ['examine']).catch(() => undefined);
    const items = giveCandidates(await ctx.driver.call<AgentItem[]>('inventory')).slice(0, 3);
    if (!items.length) return skip('nothing giveable held (only worn gear, money, packs, keys, weapons, components, writables, kits, casters, or items worth nothing)', { allow: [GIVE_REFUSED] });
    const tried: string[] = [];
    for (const item of items) {
      const g = await giveDefended(ctx, item.guid, npc.guid, null);
      if ('skip' in g) return skip(g.skip, { screenshots: await shots(ctx, 'give-npc'), allow: [GIVE_REFUSED], ...(g.gaveUp ? { allowRefusal: answersCancelAttack } : {}) });
      const r: AgentResult = g.note ? { ...g.r, message: `${g.r.message}${g.note}` } : g.r;
      if (r.ok) return ok(`gave ${item.name} to ${npc.name}: ${msg(r)}${tried.length ? ` (after: ${tried.join('; ')})` : ''}`, { screenshots: await shots(ctx, 'give-npc'), allow: [GIVE_REFUSED, GIVE_BUSY_FIRST] });
      // The NPC's no ("<npc> doesn't know what to do with that.", ACE TradeAiDoesntWant) comes with the client's own
      // attempt-failed line ("The X can't be given", ServerSaysAttemptFailed 0x7e4190): that is the NPC turning it down,
      // not the item refusing to go. Only "can't be given" alone (attuned, bonded) means try another item.
      if (NPC_TURNED_DOWN.test(r.message)) return ok(`${npc.name} turned down ${item.name} (nothing held is on its Give list): ${msg(r)}`, { screenshots: await shots(ctx, 'give-npc'), allow: [GIVE_REFUSED] });
      if (NOT_GIVEABLE.test(r.message)) { tried.push(`${item.name}: ${msg(r)}`); continue; }
      if (GIVE_REFUSED.test(r.message)) return ok(`${npc.name} turned down ${item.name} (nothing held is on its Give list): ${msg(r)}`, { screenshots: await shots(ctx, 'give-npc'), allow: [GIVE_REFUSED] });
      return fail(`giving ${item.name} to ${npc.name}: ${msg(r)}`, { screenshots: await shots(ctx, 'give-npc'), allow: [GIVE_REFUSED] });
    }
    return skip(`the server lets none of them be given: ${tried.join('; ')}`, { allow: [GIVE_REFUSED] });
  },
};

const UNKNOWN_COMMAND = /unknown command|not a valid command|unrecognized|invalid command|no such command|isn't a command/i;
const ownLine = (l: string): boolean => /^you (say|tell)\b/i.test(l);

export function chatCommandStep(cmd: string): Step {
  const id = `cmd-${cmd.replace(/^@/, '')}`;
  return {
    id, title: `Type ${cmd}`, timeoutMs: 30_000,
    async run(ctx) {
      const before = ctx.driver.peek().chat.length;
      await ctx.driver.chat(cmd);
      let reply: string[] = [];
      for (let i = 0; i < 12 && !reply.length; i++) {
        await ctx.driver.sleep(500);
        reply = ctx.driver.peek().chat.slice(before).filter((l) => !ownLine(l));
      }
      const screenshots = await shots(ctx, id);
      // Any answer is the command's own output (help text reads as refusals: "… is not allowed …").
      const allow = [/[\s\S]*/];
      if (!reply.length) return fail(`no answer to ${cmd} within 6 s`, { screenshots, allow });
      if (reply.some((l) => UNKNOWN_COMMAND.test(l))) return skip(`this era doesn't know ${cmd}: "${reply.find((l) => UNKNOWN_COMMAND.test(l))}"`, { screenshots, allow });
      return ok(`${reply.length} line${reply.length === 1 ? '' : 's'}: "${reply[0].slice(0, 160)}"${reply.length > 1 ? ' …' : ''}`, { screenshots, allow });
    },
  };
}

/** Type the era's Yes / No command (EraPlan.confirmCommand) and wait for its question, or null when none came in 6 s. */
export async function askConfirm(ctx: StepContext): Promise<Obs['dialogs'][number] | null> {
  await ctx.driver.chat(ctx.era.confirmCommand.text);
  for (let i = 0; i < 12; i++) {
    await ctx.driver.sleep(500);
    const d = ((await observe(ctx, { max: 0 })).dialogs ?? []).at(-1);
    if (d) return d;
  }
  return null;
}

export function confirmNoStep(era: EraPlan): Step {
  const cmd = era.confirmCommand.text;
  return {
    id: `cmd-${cmd.replace(/^@/, '')}-no`, title: `Type ${cmd} and answer No`, timeoutMs: 45_000,
    async run(ctx) {
      const { driver } = ctx;
      const where0 = await driver.call<{ x: number; y: number } | null>('where');
      const d = await askConfirm(ctx);
      if (!d) return fail(`${cmd}: no Yes / No question appeared within 6 s (${era.confirmCommand.why})`, { screenshots: await shots(ctx, 'confirm-missing') });
      const screenshots = await shots(ctx, 'confirm-dialog');
      const no = d.buttons.find((b) => /^no$/i.test(b)) ?? d.buttons.find((b) => /no|cancel/i.test(b));
      if (!no) return fail(`the question "${d.text}" has no No button (buttons: ${d.buttons.join(', ')})`, { screenshots });
      const r = await driver.call<AgentResult>('dialog', [no, null]);
      await driver.sleep(3000);
      const left = (await observe(ctx, { max: 0 })).dialogs ?? [];
      const me = await self(ctx);
      const where1 = await driver.call<{ x: number; y: number } | null>('where');
      const moved = where0 && where1 ? Math.hypot(where1.x - where0.x, where1.y - where0.y) : 0;
      if (!r.ok) return fail(`pressing ${no}: ${msg(r)}`, { screenshots });
      if (left.some((x) => x.text === d.text)) return fail(`the question is still open after ${no}`, { screenshots });
      if (me?.dead || moved > 20) return fail(`answered ${no}, and the character ${me?.dead ? 'died' : `moved ${moved.toFixed(0)} m`} anyway`, { screenshots });
      return ok(`"${d.text}" [${d.buttons.join('/')}]: answered ${no}; nothing happened`, { screenshots });
    },
  };
}

export const logoutAndBackStep: Step = {
  id: 'logout-relogin', title: 'Log out to character select and back in', timeoutMs: 240_000,
  async run(ctx) {
    const { driver } = ctx;
    const name = ctx.state.character;
    if (!name) return fail('no character name to enter with');
    await driver.call('logout');
    let p = await driver.probe();
    for (let i = 0; i < 120 && p.screen !== 'character-select'; i++) { await driver.sleep(500); p = await driver.probe(); }
    if (p.screen !== 'character-select') return fail(`not at character select 60 s after logging out (screen: ${p.screen})`, { screenshots: await shots(ctx, 'logout-stuck') });
    const screenshots = await shots(ctx, 'character-select');
    const r = await driver.call<AgentResult>('enterWorld', [name], 120_000);
    if (!r.ok) return fail(`entering again as ${name}: ${msg(r)}`, { screenshots });
    await driver.sleep(3000);
    p = await driver.probe();
    if (p.screen !== 'world') return fail(`entered (${msg(r)}), but the screen is ${p.screen}`, { screenshots });
    return ok(`at character select, then back in: ${msg(r)}`, { screenshots: [...screenshots, ...(await shots(ctx, 'back-in-world'))] });
  },
};

/**
 * The whole first hour, in a new player's order, for one era; `admin` adds the --admin prep after entering the world.
 * The tool adds the week's player-reported regression steps to it (playthrough-regressions.ts withRegressionSteps).
 */
export function playthroughSteps(era: EraPlan, opts: { admin?: boolean } = {}): Step[] {
  return [
    enterWorldStep,
    // Before anything that depends on where the character stands (vendors, prey, the running jump, the relogs).
    ...(opts.admin && homeCommand(era) ? [adminHomeStep] : []),
    ...era.panels.map(panelStep),
    vendorBuyStep,
    vendorSellStep,
    vendorSuppliesStep,
    killStep,
    corpseOpenStep,
    lootWalkAwayStep,
    lootRestStep,
    readScrollStep,
    eatFoodStep,
    healKitStep,
    // The --admin prep right before the magic it supplies (fast run 2, 2026-11-07: run first, @comps filled ClassicACE's
    // main pack and the vendor steps had no room), and only when a magic step runs.
    ...(opts.admin ? [adminPrepStep] : []),
    magicModeStep,
    castAtCreatureStep,
    castAtSelfStep,
    panelStep(EFFECTS_PANEL),
    giveStep,
    chatCommandStep('@help'),
    chatCommandStep('@loc'),
    chatCommandStep('@version'),
    confirmNoStep(era),
    logoutAndBackStep,
  ];
}

/** The steps to run: all but the ownRun ones, or `only` (the world entry always runs first). */
export function selectSteps(all: Step[], only: string[] | null): Step[] {
  if (!only) return all.filter((s) => !s.ownRun);
  const unknown = only.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length) throw new Error(`unknown step id(s): ${unknown.join(', ')} (have: ${all.map((s) => s.id).join(', ')})`);
  const picked = (s: Step): boolean => s.withOnly === true || (Array.isArray(s.withOnly) && s.withOnly.some((id) => only.includes(id)));
  return all.filter((s) => s.required || picked(s) || only.includes(s.id));
}

export const freshState = (): RunState => ({ character: null, vendor: null, bought: null, kill: null, caster: null, unwielded: null, supplies: {} });
