/**
 * POLICY.no-automation-worlds — some community servers forbid botting / macroing. The bridge keeps the list
 * (services/ws-tcp-bridge/src/serverCompat.ts NO_AUTOMATION_WORLDS) and says so in its answer to the page's
 * routines request (`policy` / `policyMessage`, no grant). This is the page's side: one holder of that answer.
 *
 * The rule forbids what ACTS for the player and leaves what only SHOWS INFORMATION (Jake, 2026-12-21: "only
 * forbid literal automation, not informational stuff"). One input, one derived gate:
 * `GameUI.actingAutomationAvailable` (= `automationAvailable` and no rule) beside `automationAvailable`.
 * What counts as acting is decided here, once, for every caller:
 *
 *   - typed commands: `pluginCommandActs` (`/vt`, `/automation`, and the `/ub` and `/mt` verbs that move, use,
 *     give, buy, sell, cast, jump, log out, tinker, spend experience or type for the player);
 *   - UtilityBelt's settings: `ubSettingActs` (AutoVendor, AutoTrade, AutoTinker, AutoXp, aliases, game events …);
 *   - Mag-Tools' options: `mtOptionActs` (auto trade add / accept, open main pack on login, log out on death);
 *   - the `?agent` API: `AGENT_READ_METHODS` are the calls that only read; every other one refuses
 *     (`gateAgentSurface`).
 *
 * Gone entirely on such a world: the VirindiTank window, its remote, Action History, docked panel and editor
 * (every control there sets up or runs the macro), meta views, routines and their store, the Claude connector.
 * Still there: the Virindi Views bar, the hotkey window with the hotkeys that only show or hide things, Status
 * HUD, VirindiReporter, GoArrow, VCS (routing, colours, sounds), UtilityBelt's window, maps and nametags,
 * Mag-Tools' trackers, loggers, filters and inventory tools, Splitpea. docs/automation-and-plugins.md,
 * "Server policy", has the whole table.
 *
 * The answer comes with every routines answer, so it follows the session: another world on the same page
 * clears or sets it, and a bridge deployed mid-session sets it at the page's next ask. Every era shares this.
 */
import type { AutomationPolicyNotice } from '@ac/network';

/** The page's own wording, when the bridge's answer carries none. */
export const NO_AUTOMATION_LINE = "This server doesn't allow automation, so webAC's macros and AI tools are off here.";

/** The telemetry token for the rule (AutomationReporter `automation_offered.policy`; the bridge's whitelist). */
export const NO_AUTOMATION_POLICY = 'no-automation';

/** The line to show for a bridge's notice: its own message when it sent a printable one, else the page's. */
export function policyLine(n: AutomationPolicyNotice): string {
  return n.message && /^[\x20-\x7e]{1,200}$/.test(n.message) ? n.message : NO_AUTOMATION_LINE;
}

export class ServerAutomationPolicy {
  private notice: AutomationPolicyNotice | null = null;
  private listeners: Array<(line: string | null) => void> = [];

  /** The world this session is on forbids automation. */
  get forbidden(): boolean { return this.notice !== null; }

  /** The line for the player, or null where automation is allowed. */
  get line(): string | null { return this.notice ? policyLine(this.notice) : null; }

  /** The bridge's answer (every routines answer carries one: a notice, or null). Listeners hear a change. */
  set(notice: AutomationPolicyNotice | null): void {
    const was = this.line;
    this.notice = notice;
    const now = this.line;
    if (was === now) return;
    for (const f of [...this.listeners]) { try { f(now); } catch { /* a listener's fault stays its own */ } }
  }

  onChange(f: (line: string | null) => void): () => void {
    this.listeners.push(f);
    return () => { this.listeners = this.listeners.filter((x) => x !== f); };
  }
}

/** A chat line for the plugin layer: `/automation …`, VirindiTank's `/vt` and `/vtank`, UtilityBelt's `/ub`, Mag-Tools' `/mt`, GoArrow's `/goarrow`. */
export function isPluginChatCommand(line: string): boolean {
  return /^\s*\/(automation|vt|vtank|ub|mt|goarrow)(\s|$)/i.test(line);
}

/**
 * UtilityBelt's verbs that only read or show: help, the selected object's position and id, your vitae, a
 * property dump, the date, damage and tinkering arithmetic, the quest list, the map windows, its settings and
 * the expression variables' lists, counting what you carry. Every other verb acts (use, give, follow, portal,
 * face, jump, combat state, delay, mexec, close, quit, logout, autovendor, vendor, equip, xp, alias, events,
 * prepclick, playeroption, fellow, login, swear / break allegiance, autotinker, autostack, autocram,
 * clearbugged, the network's bc / bct).
 */
export const UB_INFORM_VERBS: ReadonlySet<string> = new Set([
  '', 'help', 'pos', 'id', 'vitae', 'propertydump', 'date', 'dateutc', 'calcdamage', 'tinkcalc', 'getjob', 'myquests', 'quests',
  'dungeonmaps', 'landscapemaps', 'opt', 'listvars', 'listpvars', 'listgvars', 'count', 'netclients',
]);

/** Mag-Tools' verbs that only read or set its own options. Every other `/mt` verb acts (use, give, loot, drop, cast, equip, trade, vendor, fellow, face, click, logout, autopack). */
export const MT_INFORM_VERBS: ReadonlySet<string> = new Set(['', 'opt', 'test']);

const verbOf = (line: string, prefix: RegExp): string | null => {
  const m = prefix.exec(line);
  return m ? (m[1] ?? '').trim().split(/\s+/)[0]!.toLowerCase() : null;
};

/** A `/ub` line whose verb acts for the player (false for a line that is not `/ub`). */
export function ubCommandActs(line: string): boolean {
  const v = verbOf(line, /^\s*[/@]+ub(?:\s+(.*))?$/i);
  return v !== null && !UB_INFORM_VERBS.has(v);
}

/** A `/mt` line whose verb acts for the player (false for a line that is not `/mt`). */
export function mtCommandActs(line: string): boolean {
  const v = verbOf(line, /^\s*\/mt(?:\s+(.*))?$/i);
  return v !== null && !MT_INFORM_VERBS.has(v);
}

/**
 * A typed plugin command that acts for the player, or sets up what does: everything of VirindiTank's
 * (`/vt`, `/vtank`: the macro, its metas, routes, expressions and files), `/automation` (the macro's window
 * and panel, the Claude connector's pair / claude / pause / resume / unpair) but not `/automation bar`, and the
 * acting `/ub` and `/mt` verbs. GoArrow's commands never act. On a world that forbids automation these answer
 * with the one line.
 */
export function pluginCommandActs(line: string): boolean {
  if (/^\s*\/(vt|vtank)(\s|$)/i.test(line)) return true;
  if (/^\s*\/automation(\s|$)/i.test(line)) return !/^\s*\/automation\s+bar\s*$/i.test(line);
  return ubCommandActs(line) || mtCommandActs(line);
}

/** A UtilityBelt setting that switches on or tunes something that acts (its tool does nothing on a world that forbids automation, and its button and hotkey are not offered). */
export function ubSettingActs(name: string): boolean {
  return /^(Auto[A-Za-z]+|Aliases|GameEvents|InventoryManager|Jumper|EquipmentManager)\./i.test(name) || /^Plugin\.Portal/i.test(name);
}

/** A Mag-Tools option whose feature acts: adding to and accepting a trade, opening the main pack at login, logging out on death. */
export function mtOptionActs(path: string): boolean {
  return /^(AutoTradeAdd|AutoTradeAccept)\./.test(path) || path === 'Misc.OpenMainPackOnLogin' || path === 'Misc.LogOutOnDeath';
}

/**
 * The agent-API methods that only read (where you are, what is around, what you carry and know, the map, the
 * open vendor's list, the routine's state): these still answer on a world that forbids automation. A method
 * not named here acts, or may (a new one is refused until it is listed).
 */
export const AGENT_READ_METHODS: ReadonlySet<string> = new Set([
  'status', 'observe', 'self', 'vitals', 'events', 'waitFor', 'wait', 'inventory', 'junkChecked', 'bulkInventory', 'spells', 'spellBars', 'characterSheet', 'corpses',
  'map', 'probe', 'where', 'itemPalettes', 'keys', 'vendor', 'vendorData', 'trace', 'routineStats', 'routineStatus', 'acting',
  'screenshot', 'journalLoad',
]);

/**
 * The agent API's surface (window.__acAgent) behind the world's rule: while `line()` gives one, every method
 * that acts refuses with it (thrown, so a daemon's call fails with the reason); the reading ones answer, and
 * `status` carries the line as its `policy`. With no rule every call goes straight through, and values that
 * are not functions are as they were.
 */
export function gateAgentSurface(surface: Record<string, unknown>, line: () => string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(surface)) {
    if (typeof v !== 'function') { out[k] = v; continue; }
    const fn = v as (...a: unknown[]) => unknown;
    out[k] = (...a: unknown[]): unknown => {
      const l = line();
      if (l === null) return fn(...a);
      if (!AGENT_READ_METHODS.has(k)) throw new Error(l);
      const r = fn(...a);
      return k === 'status' && r && typeof r === 'object' ? { ...(r as Record<string, unknown>), policy: l } : r;
    };
  }
  return out;
}
