/**
 * AGENT.routine-engine — runs a RoutineProfile (packages/shared/src/routines)
 * on the agent API: the first-party replacement for VirindiTank's meta
 * system (docs/automation-and-plugins.md). Every half second, while no
 * action sequence is running, the current state's rules are checked top to
 * bottom; the first whose conditions all hold runs its actions in order,
 * each through the agent API (so a routine does exactly what a player can:
 * the no-cheating rule). A disabled module's rules never fire.
 *
 * `dryRun()` answers "which rule would fire now, and why not the others"
 * without acting — how Claude (or the editor) checks a routine against the
 * live game before turning it on.
 */
import { hazardText } from './hazards.ts';
import {
  itemTypeLabel, normalizeRoutineProfile, parseMetaView, SALVAGE_COMBINE_DEFAULTS, VT_DAMAGE, vtCanonicalName, vtDefaults, type MetaView, type MetaViewButton, type SalvageCombine,
  type LootRule, type PropTest, type Route, type RoutineAction, type RoutineCondition, type RoutineProfile, type RoutineRule, type VtVcsCategory,
} from '@ac/shared';
import { AgentApi, MAP_COORD_ORIGIN, parseMapCoords, type LootDecision } from './AgentApi.ts';
import { bulkKeepReason, heldBack } from './format.ts';
import { VtMacro, vtAttackHeight, type SpellFallback, type VtStep } from './macro/vtMacro.ts';
import { matchMonsterRow } from './macro/combatPlan.ts';
import { inMonsterRange, straightDist } from './macro/monsterRange.ts';
import { autoAttackPower, powerItemsToExamine, swingElement, wieldedPair, type PowerItem } from './macro/attackPower.ts';
import { InventoryTidy } from './macro/inventoryPlan.ts';
import { findUst, planSalvageCombine, salvageRefusal } from './macro/salvagePlan.ts';
import { isRecall, nearestStart, objectAt, openDoorOnTheWay, runCheckpoint, runRecall, runUseStep, stopsAt, walksTo, type NodeCtx } from './routeNodes.ts';
import { BEING_CAST_AT_S, PULL_LAND_MS, RECALL_MOVE_M, RECALL_WAIT_MS, awayWord, beyondSetting, holdAllows, pullLanded } from './beyondVtank.ts';
import { isCorpseDenial } from './macro/corpseBook.ts';
/** A corpse's refusal, any server (corpseBook.ts isCorpseDenial), as a chat wait's pattern. */
const CORPSE_DENIAL_WAIT = 'already in use by|do not yet have the right to loot|may not loot the|permission to loot that corpse';
/** How long an unanswered corpse open waits for a late refusal before it counts as an open that never answered. */
const LATE_REFUSAL_WAIT_MS = 1500;
import { LootExtras } from './macro/lootExtras.ts';
import { propertyDumpLines, testItemLine } from './macro/lootTest.ts';
import type { AgentObject, AgentObservation, AgentResult, AgentSelf } from './types.ts';
import { AttackStarve, type RechargeMark, type StarveKind } from './macro/attackStarve.ts';
import { componentKey, outOfText, type SupplySpell } from './supplies.ts';
import { UNNAMED_ITEM } from '../world/OpenContainerTracker.ts';
import type { NavIdleReason, RoutineDriver, RoutineErrorPlace, RoutineLifecycleEvent, RoutineStopReason } from '../telemetry/AutomationReporter.ts';
import { ROUTINE_PHASE, ROUTINE_PHASES } from '../telemetry/MainThreadCost.ts';

/** Live facts the conditions read that the observation doesn't carry. */
export interface RoutineFacts {
  /** Active enchantments by spell name, with seconds left. */
  activeSpells(): Array<{ spellId?: number; name: string; remaining: number }>;
  /** Free slots in the main pack alone, as VirindiTank's own two conditions count (docs/vtank-formats.md: 5 MainSlotsLE, 1001). */
  freePackSlots(): number;
  /** Burden as a percent of capacity. */
  burdenPercent(): number;
  /** Count of carried items whose name matches (stacks summed). */
  itemCount(name: string): number;
  /** A skill's base and buffed values by AC skill id (loot rules' character requirements). */
  skill?(id: number): { base: number; buffed: number } | null;
}

/** Which module a rule belongs to, from what it does (a disabled module's rules don't fire). */
export function ruleModules(rule: RoutineRule): Array<keyof RoutineProfile['modules']> {
  const out = new Set<keyof RoutineProfile['modules']>();
  for (const a of rule.do) {
    if (a.kind === 'cast-buffs') out.add('buffs');
    else if (a.kind === 'attack-nearest' || a.kind === 'pull') out.add('combat');
    else if (a.kind === 'loot-nearby' || a.kind === 'loot-corpse') out.add('looting');
    else if (a.kind === 'follow-route' || a.kind === 'walk-to' || a.kind === 'checkpoint' || a.kind === 'use-portal') out.add('navigation');
    else if (a.kind === 'sell-by-loot-rules') out.add('inventory');
    else if (a.kind === 'use-item' || (a.kind === 'cast' && a.target !== 'target')) {
      if (rule.when.some((c) => c.kind === 'vital-below')) out.add('vitals');
    }
  }
  return [...out];
}

/** First loot rule that matches an item (name; value/burden/types/appraisal when known), or null. */
/** What an appraisal reports about an item: property maps by kind, and its spells' names. */
export interface ItemProps {
  int?: Record<number, number>; float?: Record<number, number>; string?: Record<number, string>; bool?: Record<number, boolean>; did?: Record<number, number>;
  spells?: string[];
}

function propHolds(t: PropTest, props: ItemProps): boolean {
  const raw = t.kind === 'did' ? props.did?.[t.key] : props[t.kind]?.[t.key];
  if (t.op === 'match') return typeof raw === 'string' && new RegExp(String(t.value), 'i').test(raw);
  if (t.kind === 'string') return t.op === 'eq' ? raw === t.value : t.op === 'ne' ? raw !== t.value : false;
  // A missing number reads 0 (as VTClassic does); a DAT id compares its low 24 bits.
  let v = typeof raw === 'boolean' ? (raw ? 1 : 0) : typeof raw === 'number' ? raw : 0;
  if (t.kind === 'did') v &= 0xffffff;
  const want = Number(t.value);
  switch (t.op) {
    case 'le': return v <= want;
    case 'ge': return v >= want;
    case 'eq': return v === want;
    case 'ne': return v !== want;
    case 'flag': return (v & want) !== 0;
    default: return false;
  }
}

/** One ObjDesc subpalette of an item, in order, with its example colour (0xRRGGBB; null until the palette is loaded). */
export interface ItemPalette { id: number; example: number | null }

/** System.Drawing.Color's hue (degrees), and VTClassic's saturation (1 − min/max) and value (max/255). */
export function vtcHsv(rgb: readonly [number, number, number]): { h: number; s: number; v: number } {
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0;
  if (max !== min) {
    const d = max - min;
    h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : 1 - min / max, v: max / 255 };
}

/**
 * VTClassic's similar-colour test: some subpalette (in `slots`, if given) whose example colour has a hue
 * within maxHue degrees (no wrap-around, as VTClassic) and saturation/value within maxSV. The example
 * colour of a subpalette is its palette's colour at the middle of its range — inferred from the
 * community profiles' target colours, 21 of 23 of which are exactly that colour of a real
 * clothing palette (docs/vtank-formats.md §4.11).
 */
export function colourNear(c: { rgb: [number, number, number]; maxHue: number; maxSV: number; slots?: number[] }, palettes: readonly ItemPalette[]): boolean {
  const t = vtcHsv(c.rgb);
  return palettes.some((p, i) => {
    if (c.slots && !c.slots.includes(i)) return false;
    if (p.example === null) return false;
    const e = vtcHsv([(p.example >> 16) & 255, (p.example >> 8) & 255, p.example & 255]);
    return Math.abs(e.h - t.h) <= c.maxHue && Math.hypot(e.s - t.s, e.v - t.v) <= c.maxSV;
  });
}

/** You, for loot rules with character requirements. */
export interface LootCharacter { freeSlots: number; level: number; skill(id: number): { base: number; buffed: number } | null }

export function lootRuleFor(rules: LootRule[], item: { name: string; value?: number; burden?: number; type?: string; appraisal?: string; props?: ItemProps; descFlags?: number; palettes?: ItemPalette[] }, me?: LootCharacter): LootRule | null {
  for (const r of rules) {
    const m = r.match;
    if (r.disabled || m.unsupported) continue;
    if (m.freeSlotsAtLeast !== undefined && !(me && me.freeSlots >= m.freeSlotsAtLeast)) continue;
    if (m.characterLevelAtLeast !== undefined && !(me && me.level >= m.characterLevelAtLeast)) continue;
    if (m.characterLevelAtMost !== undefined && !(me && me.level <= m.characterLevelAtMost)) continue;
    if (m.characterSkills?.some((cs) => {
      const sk = me?.skill(cs.skill);
      return !sk || (cs.atLeast !== undefined && sk.buffed < cs.atLeast) || (cs.baseMin !== undefined && sk.base < cs.baseMin) || (cs.baseMax !== undefined && sk.base > cs.baseMax);
    })) continue;
    if (m.descFlags !== undefined && ((item.descFlags ?? 0) & m.descFlags) >>> 0 !== m.descFlags >>> 0) continue;
    if (m.palettes?.some((x) => item.palettes?.[x.slot] === undefined || (item.palettes[x.slot].id & 0xffffff) !== (x.palette & 0xffffff))) continue;
    if (m.colours?.some((c) => !colourNear(c, item.palettes ?? []))) continue;
    if (m.totalRatingsAtLeast !== undefined) {
      // GearDamage … GearHealingBoost (370–376) and GearMaxHealth (379); a missing rating reads 0.
      const r = [370, 371, 372, 373, 374, 375, 376, 379].reduce((t, k) => t + (item.props?.int?.[k] ?? 0), 0);
      if (!item.props || r < m.totalRatingsAtLeast) continue;
    }
    if (m.minDamageAtLeast !== undefined) {
      const dmg = item.props?.int?.[44];
      const variance = item.props?.float?.[22] ?? 0;
      if (dmg === undefined || dmg - dmg * variance < m.minDamageAtLeast) continue;
    }
    if (m.props?.length && !(item.props && m.props.every((t) => propHolds(t, item.props!)))) continue;
    // Every spell test must hold (VTClassic: all of a rule's requirements match).
    const spellTests = m.spells ? [m.spells, ...(m.moreSpells ?? [])] : m.moreSpells ?? [];
    if (spellTests.length) {
      const names = item.props?.spells;
      if (!names) continue;
      if (!spellTests.every((t) => {
        const yes = new RegExp(t.match, 'i');
        const no = t.notMatch ? new RegExp(t.notMatch, 'i') : null;
        return names.filter((n) => yes.test(n) && !(no && no.test(n))).length >= t.count;
      })) continue;
    }
    if (m.spellCountAtLeast !== undefined && !((item.props?.spells?.length ?? -1) >= m.spellCountAtLeast)) continue;
    if (m.name && !new RegExp(m.name, 'i').test(item.name)) continue;
    // "MeleeWeapon" (ACE's enum name) and "Melee Weapon" (the appraisal's label) are the same type.
    const norm = (t: string): string => t.replace(/\s+/g, '').toLowerCase();
    if (m.types?.length && !(item.type && m.types.some((t) => norm(t) === norm(item.type!)))) continue;
    if (m.valueAtLeast !== undefined && !(item.value !== undefined && item.value >= m.valueAtLeast)) continue;
    if (m.valueAtMost !== undefined && !(item.value !== undefined && item.value <= m.valueAtMost)) continue;
    if (m.burdenAtMost !== undefined && !(item.burden !== undefined && item.burden <= m.burdenAtMost)) continue;
    if (m.appraisal && !(item.appraisal && new RegExp(m.appraisal, 'i').test(item.appraisal))) continue;
    return r;
  }
  return null;
}

/** The facts an item's examination gives the loot rules: "Value: 1,234", "Burden: 50" (or "50 Burden Units"). */
export function appraisalFacts(text: string): { value?: number; burden?: number; appraisal: string } {
  const num = (m: RegExpMatchArray | null): number | undefined => (m ? Number(m[1].replace(/,/g, '')) : undefined);
  return {
    value: num(text.match(/\bValue:\s*([\d,]+)/)),
    burden: num(text.match(/\bBurden:\s*([\d,]+)/) ?? text.match(/([\d,]+) Burden Units/)),
    appraisal: text,
  };
}

/** Whether deciding this item needs its examination: some rule on value/burden/appraisal comes before the first rule its name and type settle. */
export function needsExamination(rules: LootRule[], item: { name: string; type: string }): boolean {
  for (const r of rules) {
    const m = r.match;
    if (m.valueAtLeast !== undefined || m.valueAtMost !== undefined || m.burdenAtMost !== undefined || m.appraisal || m.props?.length || m.spells || m.moreSpells?.length || m.spellCountAtLeast !== undefined || m.minDamageAtLeast !== undefined || m.totalRatingsAtLeast !== undefined) {
      if (lootRuleFor([{ ...r, match: { name: m.name, types: m.types } }], item)) return true;
      continue;
    }
    if (lootRuleFor([r], item)) return false;
  }
  return false;
}

export interface RoutineStatus {
  running: boolean;
  /** Running but holding still until resumed (the panel's Pause). */
  paused: boolean;
  /** Holding while the player's own command runs (handOver): which one. It carries on by itself. */
  heldFor?: string;
  profile: string | null;
  state: string | null;
  /** The rule now acting (its label, or its index). */
  acting: string | null;
  /** The floor hurting you where you stand, no creature (agent/hazards.ts): "acid, 31-34 health about every 3 s, 5 hits". */
  hazard?: string;
  last: string[];
  /** When the current state was entered (the engine's clock). */
  stateSince?: number;
  /** The last state change: from, to, and the rule that made it. */
  lastChange?: { from: string; to: string; rule: string | null } | null;
  /** Rules that fired and wait to re-arm (ruleFiring 'once'), as "state#index": VirindiTank's Meta tab lists them in red. */
  spent?: string[];
  /** A Force Buff round is under way. */
  forcingBuffs?: boolean;
  /** The loaded route and the point it walks to next (VirindiTank's current waypoint). */
  nav?: { route: string; point: number; done: boolean };
  /** A Follow route: whom it follows, whether they are in sight (out of sight: standing still), and the corners of their path still to run. */
  follow?: { target: string; inSight: boolean; trail: number };
  /**
   * Navigation is on and the route isn't being walked, and why (BUG.vtank-nav-stands-still): `short` for the window's
   * status line, `text` for the chat line and the agent. Absent: walking, or navigation off.
   */
  navWait?: { reason: NavIdleReason; short: string; text: string };
  /**
   * Yielding for a bridge deploy's server switch (serverSwitchStep): since when (a lull the run had anyway), and what it
   * does meanwhile ('defending' against what came at it, going to 'peace', 'looting' its kills, 'walking' its route
   * where nothing is near, 'holding' still). Not shown in the VTank window: the move is meant to go unnoticed. Absent
   * otherwise.
   */
  serverSwitch?: { since: number; phase: SwitchPhase };
}

/** What a run holding for a server switch is doing (RoutineStatus.serverSwitch). */
export type SwitchPhase = 'defending' | 'peace' | 'looting' | 'walking' | 'holding';

/** What this run has done (the panel's Stats tab), since it started. */
export interface RoutineStats {
  startedAt: number | null;
  /** When the run ended; absent while it goes on. Its figures stand as of then. */
  endedAt?: number;
  xpGained: number;
  kills: number;
  deaths: number;
  /** Items taken by a keep / keep-up-to / salvage / sell rule, and items left on corpses. */
  kept: number;
  left: number;
  sold: number;
  rebuffs: number;
  /** Milliseconds spent in each state. */
  stateTime: Record<string, number>;
}

const emptyStats = (): RoutineStats => ({ startedAt: null, xpGained: 0, kills: 0, deaths: 0, kept: 0, left: 0, sold: 0, rebuffs: 0, stateTime: {} });

const STEP_MS = 500;
/**
 * Navigation on and the character no more than NAV_IDLE_M from where it stood this long: it says why, once per reason a
 * run (a chat line, and the nav_idle report). BUG.vtank-nav-stands-still (2026-11-07): a player's character "just stands
 * there" with navigation on, and nothing said why.
 */
export const NAV_IDLE_MS = 20_000;
/** The same words of a stand with every monster left alone (noteLeftAlone) are not logged again within this. */
const LEFT_ALONE_SAY_MS = 120_000;
const NAV_IDLE_M = 2;
/** Walks to route points that failed in a row before the route counts as unreachable (no_path). */
const NAV_FAILS_NO_PATH = 3;
/** The shared look the rules are checked against (metres); a condition reaching farther asks for its own range. */
const RULE_SIGHT_M = 120;

/** VirindiTank's defaults for the settings the macro reads (overridden by the profile's settings, then by set-setting). */
/** The macro's starting settings: VirindiTank's defaults (vtankOptions.ts; EnableMeta is on there, see its note). */
/** A VirindiTank command line (/vt … or /vtank …), or a UtilityBelt one (/ub …): the automation window's handler runs both. */
export const VT_COMMAND = /^\s*\/(vt|vtank|ub)(\s|$)/i;

export const MACRO_DEFAULTS: Record<string, string | number | boolean> = { ...vtDefaults(), BuffSet: '' };

/** Does any rule (through Not) use this condition kind? */
function usesCondition(p: RoutineProfile, kind: RoutineCondition['kind']): boolean {
  const has = (c: RoutineCondition): boolean => c.kind === kind || (c.kind === 'not' && has(c.condition)) || ((c.kind === 'any' || c.kind === 'all') && c.conditions.some(has));
  return p.states.some((s) => s.rules.some((r) => !r.disabled && r.when.some(has)));
}

/** What a rule's actions are to the count of steps that hold the attack up (watchStarved); null: neither an attack nor one of those. */
function ruleWork(rule: RoutineRule, name: string): { label: string; does: StarveKind; mark?: RechargeMark } | null {
  const label = `rule "${name}"`;
  if (rule.do.some((a) => a.kind === 'attack-nearest' || a.kind === 'pull' || (a.kind === 'cast' && a.target === 'target'))) return { label, does: 'attack' };
  const low = rule.when.find((c) => c.kind === 'vital-below');
  if (low?.kind === 'vital-below' && ruleModules(rule).includes('vitals')) return { label, does: 'recharge', mark: { vital: low.vital, setting: name, level: low.percent, rule: true } };
  return rule.do.some((a) => a.kind === 'cast-buffs') ? { label, does: 'buff' } : null;
}

/** A profile's settings as the macro reads them: VirindiTank's defaults, then the profile's (any spelling). */
function standbySettings(p: RoutineProfile): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = { ...MACRO_DEFAULTS };
  for (const [k, v] of Object.entries(p.settings ?? {})) out[vtCanonicalName(k)] = v;
  return out;
}

const truthySetting = (v: string | number | boolean | undefined): boolean => v === true || v === 1 || (typeof v === 'string' && /^(true|1|yes|on)$/i.test(v));
/** After the player's own command answers, the routine holds this long before its next step (handOver). */
export const HAND_GRACE_MS = 3_000;
/** A plain buff set refused this many times in a row rests this long (ms). */
const BUFF_SET_TRIES = 3, BUFF_SET_REST_MS = 60_000;
/** The hand commands that only move you (walk_to, follow): the routine's buffing goes on between your steps (buffWhileYouWalk). */
const HAND_WALKS: ReadonlySet<string> = new Set(['walk_to', 'follow']);
/** The hand commands that leave you where you stand: a guard still walks back to its place after one (GuardWalkDistance). */
const HAND_STAYS: ReadonlySet<string> = new Set(['attack', 'cast', 'heal', 'equip', 'unequip', 'combatMode', 'drop', 'turn']);
/** A rule whose every action found nothing to do rests this long, so the rules below it get their turn. */
export const IDLE_REST_MS = 30_000;
/** NPC Talk (VirindiTank): how long each use of the NPC waits for its tell, and when the step gives up. */
export const TALK_USE_WAIT_MS = 10_000;
export const TALK_GIVE_UP_MS = 300_000;
/** Recent kills remembered for looting (enough for a ring's or an arc's worth). */
const KILLS_KEPT = 30;
/** VTank opens corpses within arm's reach, a little over 5 m (MOSS Looting.CorpseScan CorpseOpenRangeMeters 240/48). */
export const CORPSE_OPEN_RANGE_M = 5;
/**
 * Loot Only Rare Corpses: how long before your rare's announcement its kill may be. VTank takes corpses
 * that appeared up to 5 s before it (MOSS RareAnnouncementLeadSeconds); ours times the kill, which is the
 * death's start, a few seconds before its corpse appears, so 5 s more.
 */
const RARE_LEAD_MS = 10_000;
/** A corpse that came into view up to this long before its kill was told is still that kill's (the AC1999 server's deaths are settled by the corpse itself). */
const KILL_CORPSE_LEAD_MS = 3_000;
/** The corpse of a monster so named: ACE's "Corpse of X", or a rift's "Treasure of X" (Creature_Death.cs CreateCorpse, TreasureCorpse). */
const isCorpseOf = (corpse: string, monster: string): boolean => !!monster && (corpse === `Corpse of ${monster}` || corpse === `Treasure of ${monster}`);
/** A Salvage item the server didn't take after this many sends is kept (reported), not tried for ever. */
const SALVAGE_TRIES = 3;
/** How long an item waits for its appraisal (NumTimesTinkered) before it is kept unsalvaged. */
const SALVAGE_EXAMINE_MS = 10_000;
/** A bag that won't combine after this many tries is left alone (MOSS: a "bugged salvage bag" after 40). */
const COMBINE_TRIES = 40;

/**
 * VTank's next corpse (MOSS Looting.CorpseScan SelectCorpse): among those within CORPSE_OPEN_RANGE_M,
 * the one needing the least turn to face; with none that close, the nearest (the one to walk to).
 */
export function pickCorpse<T extends { dist: number; dz?: number; relBearing: number }>(corpses: T[]): T | undefined {
  const close = corpses.filter((c) => straightDist(c) <= CORPSE_OPEN_RANGE_M);
  const pool = close.length ? close : corpses;
  const metric = (c: T) => (close.length ? Math.abs(c.relBearing) : straightDist(c));
  let best: T | undefined;
  for (const c of pool) if (!best || metric(c) < metric(best)) best = c;
  return best;
}

export class RoutineEngine {
  private profile: RoutineProfile | null = null;
  /**
   * A bridge deploy wants to move the session (AgentApi.serverSwitchPending; session/DrainHandover.ts) and the run yields
   * for it: since when, and what it is doing.
   */
  private switchHold: { since: number; phase: SwitchPhase } | null = null;
  /** While yielding for a server switch: the only monsters the run may fight (those on it). */
  private switchTargets: Set<number> | null = null;
  private state = '';
  private stateSince = 0;
  private busy = false;
  private acting: string | null = null;
  private log: string[] = [];
  private lastStep = -Infinity;
  private chatSeq = 0;
  private routeIndex = new Map<string, { i: number; dir: 1 | -1 }>();
  /**
   * Creatures this routine killed recently (whose corpses it may loot), newest last. `corpse`: the corpse taken to be
   * its own ({@link matchCorpses}). `looted`: that corpse is done with (looted, given up on, or lying where the floor
   * hurts). `looked`: its corpse was waited for and didn't come (or the one that did was someone else's): not waited for
   * again, but still looted should it turn up ({@link killsDue}).
   */
  /**
   * Your kills and the deaths of what this run fought, newest last. `notice`: the server told you it was yours
   * ({@link heardKill}); `guid`: its death was seen ({@link foughtDied}); `counted`: in stats.kills. One death is one entry.
   */
  private kills: Array<{ name: string; at: number; corpse?: number; looted?: boolean; looked?: boolean; notice?: boolean; guid?: number; counted?: boolean }> = [];
  /** A death and its notice come this close together (ms): the notice first, the body gone once its death motion ends. */
  static readonly KILL_PAIR_MS = 15_000;

  /**
   * BUG.routine-kills-undercount (2026-12-25) — a kill of yours, by the server's own word (KillerNotification 0x01AD, sent to
   * the killer alone, once a kill, whatever killed it: a blow, a ring's or arc's splash, a spell still working after you
   * turned to the next one). The count used to come from target-died events, which are raised only for the attack target and
   * the last one cast at: of a group dying close together, the others were never counted, nor their corpses waited for.
   * `name` '': the line's wording is not known.
   */
  heardKill(name: string): void {
    if (!this.profile) return;
    const at = this.now();
    // Its death was seen a moment before the notice (the same burst of packets): the same kill.
    const seen = [...this.kills].reverse().find((k) => !k.notice && k.guid !== undefined && at - k.at <= 3000 && (!name || k.name.toLowerCase() === name.toLowerCase()));
    if (seen) seen.notice = true;
    const k = seen ?? { name, at, notice: true };
    if (!seen) this.kills = [...this.kills, k].slice(-KILLS_KEPT);
    if (!k.counted) { k.counted = true; this.stats.kills++; }
  }

  /**
   * Something this run fought died. Yours when a notice said so (counted there already). Without one it was a fellow's or a
   * passer-by's kill: its corpse is still looked at (the corpse says whose it is), and nothing is counted; unless no other
   * player is in sight, when it was yours after all (a summoned pet's kill, for which ACE sends no notice). `at`: when it
   * died, not when this is read (a long step can lie between, and the notice would no longer pair with it).
   */
  private foughtDied(name: string, guid: number, at: number): void {
    if (this.kills.some((k) => k.guid === guid)) return;
    const told = this.kills.find((k) => k.notice && k.guid === undefined && at - k.at <= RoutineEngine.KILL_PAIR_MS && k.at - at <= 3000 && (!k.name || k.name.toLowerCase() === name.toLowerCase()));
    if (told) { told.guid = guid; told.name ||= name; return; }
    const mine = !this.api.playersInSight();
    this.kills = [...this.kills, { name, at, guid, ...(mine ? { counted: true } : {}) }].slice(-KILLS_KEPT);
    if (mine) this.stats.kills++;
  }
  /**
   * VirindiTank's looting beyond the rules (macro/lootExtras.ts): the corpse book (whose corpse, looted,
   * refused, skipped), unknown scrolls to read and mana donors to drain.
   */
  readonly loot: LootExtras;
  /** When the latest rare of yours was announced (Loot Only Rare Corpses looks at kills around then). */
  private rareAt = -Infinity;
  private stopRequested = false;
  private paused = false;
  /** Paused because the player took over from the AI (ClaudeControl), so resumeTakeover may carry it on; any other pause is the player's own. */
  private pausedByTakeover = false;
  /** Events at or before this sequence number are already accounted for (portal / death conditions). */
  private eventMark = 0;
  /** The route the macro walks (load-route / VTank's Embed Nav). */
  private nav: { route: Route; i: number; dir: 1 | -1; done: boolean; empty?: boolean } | null = null;
  /** OpenDoors: doors left alone for a while (wouldn't open, or locked past our lockpicks). */
  private doorSkip = new Map<number, number>();
  /** The route point NavFarStopRange last held the route at (said once per point). */
  private farHeld: string | null = null;
  /**
   * The profile's Auto-Navigation route (navRoute) the run last took: a different one in an edit (the window's dropdown,
   * or the Route tab's first Add making "Route 1") loads it, as VirindiTank's dropdown loads a route into the running macro.
   */
  private navFromProfile: string | undefined = undefined;
  /** Walks to route points that failed in a row (reset by one that arrives), the last one's answer, and whether it was said. */
  private navFails = 0;
  private navFailMsg = '';
  private navFailSaid = false;
  /** Why navigation isn't walking, as the last macro step found it (status().navWait). */
  private navWhy: { reason: NavIdleReason; short: string; text: string } | null = null;
  /** Where the character stood since when, while navigation is on (the nav_idle watch), and the reasons said this run. */
  private navStill: { x: number; y: number; since: number } | null = null;
  private navIdleSaid = new Set<NavIdleReason>();
  /**
   * When the route last found the character standing where it is meant to: every point of a looping route within reach
   * (a one-point route, the way to camp a spot), or a Follow route's leader. Standing there is no stall
   * (BUG.camp-route-idle-spam, webac#43).
   */
  private navPostAt = -Infinity;
  private callStack: string[] = [];
  /**
   * A Follow route's leader: where they have been (global metres, the
   * corners of their path still ahead of us: FollowAroundCorners), whether
   * they are in sight, and whether a leg toward them is under way.
   */
  /**
   * `lastSeen`: the leader is out of the client's sight in the dungeon you're in (a room yours can't see) and was placed
   * there a moment ago (AgentApi.fellowLastSeen): walked to by the doorway route, as plain follow does, not stood for.
   */
  private follow: { who: string; trail: Array<{ x: number; y: number }>; inSight: boolean; sampledAt: number; walking: 'lead' | 'corner' | 'last-seen' | 'portal' | null; lastSeen?: { agoS: number | null } | null; portal?: { guid: number; name: string; why: string } | null; noWayUntil?: number;
    /** Where the leader was at the last sample that saw them (global metres), when, whether on the landscape, and a spot they ran from (their heading). */
    lastPlace?: { x: number; y: number; at: number; outdoors: boolean; from?: { x: number; y: number } };
    /** Out of the client's range on the landscape: the spots still to run to after them (their last place, then on the way they were going). */
    landscape?: { goals: Array<{ x: number; y: number }>; at: number } | null } | null = null;
  /** Portals the Follow tried to take after its leader and couldn't (guid → when): not tried again for FOLLOW_PORTAL_RETRY_MS. */
  private followPortalFailed = new Map<number, number>();
  /** ruleFiring 'once': rules (state#index) that fired and wait for their conditions to turn false. */
  private spent = new Set<string>();
  /** Loot Only Rare Corpses: a rare of yours was announced and not looted yet. */
  private rarePending = false;
  private rareMark = 0;
  /** Autostack / Autocram (and UB's /ub autostack / autocram passes): one move at a time, each waiting for the server's answer. */
  private tidyRun: InventoryTidy | null = null;
  get tidy(): InventoryTidy { return (this.tidyRun ??= new InventoryTidy(this.api, this.now)); }
  /** Wielded weapons the macro asked to examine for the power bar (once each). */
  private powerAsked = new Set<number>();
  /** VirindiTank's planners, for profiles with its tabs (made on first use). */
  private vt: VtMacro | null = null;
  /** Items a Salvage loot rule took (guid → name, sends tried, when its appraisal was asked for), waiting for the Ust. */
  private toSalvage = new Map<number, { name: string; tries: number; askedAt?: number }>();
  /** The "no Ust" warning was given (again only after a Ust has come and gone). */
  private warnedNoUst = false;
  /** CombineSalvage: tries per bag, and bags given up on. */
  private combineTries = new Map<number, number>();
  private combineSkip = new Set<number>();
  /** The loot set in use (start's lootSet, then load-loot), whose SalvageCombine bands apply; null: the profile's own loot. */
  private activeLootSet: string | null = null;
  /** A death already counted (StopMacroOnDeath off holds still while dead). */
  private deadSeen = false;
  /** AgentApi.deaths() when the run began, or at the last death dealt with (diedStep). */
  private deathMark = 0;
  /** The macro's plain buff set: casts refused in a row, and until when it rests after BUFF_SET_TRIES of them. */
  private buffSetMisses = { n: 0, until: 0 };
  /** When the run last resumed from a pause (Seconds in State counts from it, as VTank's does from switching on). */
  private resumedAt = -Infinity;
  private watchdog: { state: string; meters: number; seconds: number; samples: Array<{ t: number; x: number; y: number }> } | null = null;
  /** hold-position's anchor (beyond VTank, Jake 2026-10-12): attack-nearest and the macro fight nothing farther than `meters` from it. */
  private hold: { x: number; y: number; meters: number } | null = null;
  private settings: Record<string, string | number | boolean> = {};
  /** The profile a dry run is checking (another one than the running profile, maybe). */
  private checking: RoutineProfile | null = null;
  /** The expression evaluator, when one is attached (VirindiTank meta expressions). */
  expressions: { test(expr: string): boolean; run(expr: string): string; setVar?(name: string, value: string): void } | null = null;
  private lastChange: { from: string; to: string; rule: string | null } | null = null;
  /** Rules (by state + index) resting after a pass where they found nothing to do, until this time. */
  private resting = new Map<string, number>();
  /** Bumped by pause/stop: an action sequence started under an older generation ends at its next step. */
  private gen = 0;
  private stats: RoutineStats = emptyStats();
  private xpAtStart = 0;
  private stateClock = 0;
  /** Where meta views open (GameUI; main.ts wires it). */
  views: {
    open(name: string, view: MetaView, click: (b: MetaViewButton) => void): void; close(name: string): void; closeAll(): void;
    /** Expressions' uigetcontrol / uisetlabel: a named control of an open view, and its button label. */
    hasControl?(view: string, control: string): boolean;
    setLabel?(view: string, control: string, text: string): boolean;
  } | null = null;

  /** A meta view's button: its actionexpr runs, then its setstate (VirindiTank's Meta_Views). */
  viewButton(b: MetaViewButton): void {
    if (!this.profile) return;
    if (b.actionexpr) { try { this.expressions?.run(b.actionexpr); } catch (e) { this.note(`view button ${b.name}: ${(e as Error).message}`); } }
    if (b.setstate && this.profile.states.some((s) => s.name === b.setstate)) this.enterState(b.setstate, `view button ${b.name}`);
  }

  /** VirindiTank's /vt commands (the window's handler; main.ts wires it). */
  onVtCommand: ((line: string) => void) | null = null;
  /** VirindiTank's /vt fakedeath: the meta's Character Death fires as if you had died. */
  fakeDeath(): AgentResult { this.api.push('death', 'fake death (/vt fakedeath)'); return { ok: true, message: 'fake death' }; }
  /**
   * Player-facing reports ("Kept Pyreals (rule: Money)"); main.ts prints them to chat as [Automation].
   * `category` is VTank's Virindi Chat System category when the line's source says it (Echo, MetaUpdates,
   * Errors, Warnings); otherwise main.ts files it under CommandLine.
   */
  onReport: ((text: string, category?: VtVcsCategory) => void) | null = null;
  /**
   * OBS.automation-usage — a run started, stopped (a closed reason) or had an action fail (a closed place);
   * main.ts hands these to telemetry/AutomationReporter.ts. Never throws into the run.
   */
  onLifecycle: ((e: RoutineLifecycleEvent) => void) | null = null;

  private lifecycle(e: RoutineLifecycleEvent): void {
    try { this.onLifecycle?.(e); } catch { /* telemetry never stops the routine */ }
  }

  /** An action sequence threw: the run's log, and the lifecycle's error. */
  private failed(where: RoutineErrorPlace, e: unknown, label = 'error'): void {
    this.note(`${label}: ${String((e as Error)?.message ?? e)}`);
    this.lifecycle({ type: 'error', where });
  }

  constructor(private readonly api: AgentApi, private readonly facts: RoutineFacts, private readonly now: () => number) {
    this.loot = new LootExtras(api, now, (t) => this.report(t));
  }

  /**
   * Run `profile`. `driver`: who asked, for the usage report — the agent API by default; the player's
   * own windows and /vt commands say 'player' (main.ts). A run already going ends as 'replaced'.
   */
  start(given: RoutineProfile, driver: RoutineDriver = 'agent'): AgentResult {
    // A profile from storage or the relay, complete (BUG.routine-partial-profile-crash: one with no states threw every tick).
    const profile = normalizeRoutineProfile(given);
    if (this.profile) this.lifecycle({ type: 'stop', reason: 'replaced' });
    // A copy: the panel's module switches change this run, not the stored document.
    this.profile = { ...profile, modules: { ...profile.modules } };
    this.componentsOut.clear();
    this.vt?.lookAgain();
    this.vt?.leavePost();
    if (this.vt) this.vt.buffPass = [];
    this.state = profile.initialState;
    this.stateSince = this.now();
    this.stopRequested = false;
    this.paused = false;
    this.stats = { ...emptyStats(), startedAt: this.now() };
    this.resting.clear();
    if (this.switchHold) this.api.serverSwitchYield(false);
    this.switchHold = null;
    this.switchTargets = null;
    this.stateClock = this.now();
    this.xpAtStart = this.api.self()?.xp?.total ?? 0;
    this.chatSeq = this.api.currentSeq();
    this.eventMark = this.api.currentSeq();
    this.nav = null;
    this.follow = null;
    this.callStack = [];
    this.spent.clear();
    this.deadSeen = false;
    this.deathMark = this.api.deaths();
    this.buffSetMisses = { n: 0, until: 0 };
    this.resumedAt = -Infinity;
    this.rareAt = -Infinity;
    this.rarePending = false;
    this.rareMark = this.api.currentSeq();
    this.watchdog = null;
    this.hold = null;
    this.hand = null;
    this.handNoted = false;
    this.useHeldNoted = false;
    this.handPick = null;
    this.settings = { ...MACRO_DEFAULTS };
    this.coverSaid.clear();
    for (const [k, v] of Object.entries(profile.settings ?? {})) this.settings[vtCanonicalName(k)] = v;
    // VirindiTank's Auto-Navigation and Looting profiles: the route and loot set it starts with.
    const navRoute = profile.navRoute ? profile.routes.find((r) => r.name === profile.navRoute) : undefined;
    this.reversed = false;
    this.navFromProfile = profile.navRoute;
    this.navFails = 0;
    this.navFailSaid = false;
    this.navWhy = null;
    this.navStill = null;
    this.navIdleSaid.clear();
    this.navPostAt = -Infinity;
    this.combatIdle = { since: -1, said: false };
    this.aloneIdle = { since: -1, said: false, text: '', at: -Infinity };
    this.starve.clear();
    this.attackBarred.clear();
    if (navRoute) this.nav = this.loadNav(navRoute);
    this.activeLootSet = null;
    if (profile.lootSet && profile.lootSets?.[profile.lootSet]) { this.profile.loot = profile.lootSets[profile.lootSet]; this.activeLootSet = profile.lootSet; }
    // The character it runs on (a new login stops it: enteredWorld); none yet before the world.
    const screen = this.api.status().screen;
    const inWorld = screen === 'world' || screen === 'portal-space';
    const me = inWorld ? this.api.self() : null;
    this.runCharacter = me ? me.guid >>> 0 : inWorld ? this.sessionCharacter : null;
    this.note(`started "${profile.name}" in "${this.state}"`);
    this.lifecycle({ type: 'start', profile, driver });
    return { ok: true, message: `running "${profile.name}" (starts in "${this.state}")` };
  }

  /** End the run. `reason`: why, for the usage report (the agent API by default; main.ts's player surfaces say 'player'). */
  stop(why = 'stopped', reason: RoutineStopReason = 'agent'): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    this.lifecycle({ type: 'stop', reason });
    this.clockState();
    this.note(`${why}`);
    this.paused = false;
    this.stopRequested = true;
    // A stopped run holds nothing: the move waits on the player's own calm, as for anyone.
    if (this.switchHold) { this.switchHold = null; this.switchTargets = null; this.api.serverSwitchYield(false); }
    const name = this.profile.name;
    const now = this.statsNow();
    this.stats = { ...now, endedAt: this.now() };
    // Whoever supervises it asked for this stop, or is told of it (a death by its own event).
    if (reason !== 'agent' && reason !== 'died') this.api.routineEvent(`your routine "${name}" ${why}${reason === 'rule' && this.acting ? ` ("${this.acting}")` : ''}`);
    // A meta's views go with the run.
    this.views?.closeAll();
    this.profile = null;
    this.api.stopMoving();
    return { ok: true, message: `stopped "${name}"` };
  }

  /**
   * BUG.macro-runs-across-character-change (production 2026-11-25, trace 399de00dc21ab87c, Dark Majesty): a macro
   * started on one character kept running through a logout and three other characters' logins, and the next one
   * walked toward the first one's dungeon route point. VirindiTank is a Decal plugin: each login starts it afresh,
   * with Run Macro off and the character's own profiles (docs/vtank-macro-behavior.md §1 "off at login", §2).
   *
   * The character the run was started on (its guid); null: started outside the world (the agent API at character
   * select), and the next one to enter takes it.
   */
  private runCharacter: number | null = null;
  /** The character this engine's per-login state (planners, kills, route positions) belongs to. */
  private sessionCharacter: number | null = null;

  /**
   * A deliberate logout (the server's CharacterLogOff, main.ts): the run ends ('logout'), and what the engine kept for
   * this login goes with it. Never called for an unexpected drop the page resumes (docs/reconnect.md path 1) or a
   * bridge handover (docs/bridge-handover.md): those keep the run, its route and its nav failures.
   */
  loggedOut(): void {
    if (this.profile) this.stop('stopped: you logged out', 'logout');
    this.dropLoginState();
    this.sessionCharacter = null;
  }

  /**
   * The world is up for `character` (main.ts, at each world entry). `resumed`: the automatic resume after an unexpected
   * drop, re-entering the same session's character. A run carries on through a resume of the character it was started
   * on; any other entry (a fresh login, or a resume that came back as someone else) is a new login, where VirindiTank's
   * macro is off: a run still going then (a session that ended without a logout: the resume failed, the tab gave the
   * account to another, a quit from the Disconnected screen) stops ('logout'), said in chat.
   */
  enteredWorld(character: number | null, resumed: boolean): void {
    const c = character === null ? null : character >>> 0;
    const newLogin = !resumed || (c !== null && this.sessionCharacter !== null && this.sessionCharacter !== c);
    if (this.profile) {
      if (this.runCharacter === null) {
        // Started outside the world (the agent API at character select): this character's run.
        this.runCharacter = c;
      } else if (newLogin || (c !== null && this.runCharacter !== c)) {
        const name = this.profile.name;
        this.stop('stopped: a new login (the macro is off at login)', 'logout');
        this.report(`Stopped "${name}": it was running when you logged in, and VirindiTank's macro starts off at each login. Start it again from the VirindiTank window.`, 'Warnings');
      }
    }
    if (newLogin) this.dropLoginState();
    this.sessionCharacter = c;
  }

  /**
   * What the engine keeps for one login and a new one must not inherit: VirindiTank's planners (a Force Buff round,
   * the wand refusals, the monsters fought, debuffs cast), kills waiting for loot, salvage and pack moves under way,
   * route positions, the route the stopped run held and doors given up on. The player's stored profiles, routes,
   * loot sets and settings are not here: they live in the account's document (VTankWindow / RoutineSync) untouched.
   */
  private dropLoginState(): void {
    this.vt = null;
    this.kills = [];
    this.toSalvage.clear();
    this.warnedNoUst = false;
    this.combineTries.clear();
    this.combineSkip.clear();
    this.powerAsked.clear();
    this.doorSkip.clear();
    this.followPortalFailed.clear();
    this.routeIndex.clear();
    this.tidyRun = null;
    this.rarePending = false;
    // A run started at character select for this login keeps the route it loaded.
    if (!this.profile) { this.nav = null; this.follow = null; this.runCharacter = null; }
  }

  status(): RoutineStatus {
    return {
      running: !!this.profile, paused: !!this.profile && this.paused, ...(this.profile && this.hand ? { heldFor: this.hand.what } : {}), profile: this.profile?.name ?? null, state: this.profile ? this.state : null,
      acting: this.acting, ...((h) => (h ? { hazard: h } : {}))(this.profile ? this.api.hazardShort() : null), last: this.log.slice(-12), stateSince: this.stateSince, lastChange: this.lastChange, spent: [...this.spent], forcingBuffs: !!this.vt?.forcing,
      ...(this.nav ? { nav: { route: this.nav.route.name, point: this.nav.i, done: this.nav.done } } : {}),
      ...(this.follow && this.nav?.route.mode === 'follow' ? { follow: { target: this.follow.who, inSight: this.follow.inSight, trail: this.follow.trail.length } } : {}),
      ...(this.profile && !this.paused && this.navWhy && truthySetting(this.settings.EnableNav) ? { navWait: { ...this.navWhy } } : {}),
      ...(this.profile && this.switchHold ? { serverSwitch: { since: this.switchHold.since, phase: this.switchHold.phase } } : {}),
    };
  }

  /**
   * What the running macro does on its own that a hand cast just did, for that cast's answer (said once per kind each
   * run): its Helper's level for a fellow's vital (DoHelp + Recharge-Helper-HitP / -Stam / -Mana: VTank restores a
   * fellow's vital below it, and the -Stam and -Mana defaults of 1 % keep it from ever doing so), and its own-buff
   * upkeep (EnableBuffing, RebuffTimeRemainingSeconds). Arcanist cast Revitalize Other on Bulwark by hand 23 times
   * a segment with "Arcanist fights" running at Recharge-Helper-Stam 1 (2026-10-18 19:26–20:30Z). Null: nothing to say.
   */
  coverFor(kind: 'health' | 'stamina' | 'mana' | 'self-buff'): { profile: string; setting: string; value: number; on: boolean } | null {
    // on: the Helper may act (DoHelp), or own-buff upkeep is on.
    const p = this.profile;
    if (!p || this.paused || !p.macro || !p.vtank || this.coverSaid.has(kind)) return null;
    let out: { profile: string; setting: string; value: number; on: boolean } | null = null;
    if (kind === 'self-buff') {
      if (!p.modules.buffs || !truthySetting(this.settings.EnableBuffing)) return null;
      out = { profile: p.name, setting: 'RebuffTimeRemainingSeconds', value: Number(this.settings.RebuffTimeRemainingSeconds) || 0, on: true };
    } else {
      const setting = `Recharge-Helper-${({ health: 'HitP', stamina: 'Stam', mana: 'Mana' } as const)[kind]}`;
      const value = Number(this.settings[setting]) || 0;
      out = { profile: p.name, setting, value, on: truthySetting(this.settings.DoHelp) };
    }
    this.coverSaid.add(kind);
    return out;
  }
  /** The kinds coverFor said this run. */
  private coverSaid = new Set<string>();

  /**
   * The running macro profile's name when it fights for you (running, not paused, the macro with EnableCombat and the
   * combat module on), else null: a kill's target-died note says the routine takes the next target itself.
   */
  fightsForYou(): string | null {
    const p = this.profile;
    if (!p || this.paused || !p.macro || !p.modules.combat || !truthySetting(this.settings.EnableCombat)) return null;
    return p.name;
  }

  /** When this routine last counted a kill (the engine's clock), or null: the supervisor's quiet check reads it (AgentApi.vitals). */
  lastKillAt(): number | null { return this.kills.length ? this.kills[this.kills.length - 1].at : null; }

  /** The running profile (UtilityBelt's AutoVendor / equip / ig read its loot sets), or null. */
  get loadedProfile(): RoutineProfile | null { return this.profile; }

  /** Until when UtilityBelt holds the macro's navigation (its VTank Navigation lock: vendor, give, jump, portal). */
  private navHeldUntil = 0;
  /** UtilityBelt's navigation lock: no route walking for `ms` (0 lets go). */
  holdNav(ms: number): void { this.navHeldUntil = ms > 0 ? this.now() + ms : 0; }

  /**
   * UtilityBelt's `/ub follow` (Plugin.FollowChar): load a Follow route on this player and switch
   * navigation on, as UB loads VTank's "UBFollow" nav. Not saved in the profile.
   */
  followPlayer(name: string): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running (start the macro first: /vt start)' };
    this.reversed = false;
    this.nav = this.loadNav({ name: 'UBFollow', mode: 'follow', follow: name, points: [] });
    this.settings.EnableNav = true;
    return { ok: true, message: `following ${name}` };
  }

  /** Hold still (the current action finishes its step; nothing new starts) until resume(). */
  pause(by: 'hand' | 'takeover' = 'hand'): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    if (this.paused) {
      if (by === 'hand') this.pausedByTakeover = false;
      return { ok: true, message: 'already paused' };
    }
    this.paused = true;
    this.pausedByTakeover = by === 'takeover';
    this.vt?.leavePost();
    this.starve.end();
    this.gen++;
    this.api.stopMoving();
    this.note('paused');
    this.api.routineEvent(`your routine "${this.profile.name}" is paused: the player took control or paused it`, true);
    return { ok: true, message: `paused "${this.profile.name}"` };
  }

  /** BUG.takeover-routine-stays-paused — carry on after a takeover's pause; never one the player or the AI made since. */
  resumeTakeover(): boolean {
    if (!this.profile || !this.paused || !this.pausedByTakeover) return false;
    this.resume();
    this.api.routineEvent(`your routine "${this.profile.name}" carries on: the player handed back`, true);
    return true;
  }

  resume(): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    if (!this.paused) return { ok: true, message: 'already running' };
    this.paused = false;
    this.resumedAt = this.now();
    this.combatIdle = { since: -1, said: false };
    this.note('resumed');
    return { ok: true, message: `resumed "${this.profile.name}" in "${this.state}"` };
  }

  /**
   * The player's own action while a routine runs (beyond VTank, STREAM.routines-default 2026-10-17): the agent surface
   * calls this for every command that moves, fights, uses or trades (AgentApi.surface), so Claude stepping in to loot a
   * corpse, walk somewhere, cast a buff on a fellow or pull a monster isn't fought over by the routine's next step. The
   * routine holds (nothing new starts, a long wait inside a step ends) while that command runs and for HAND_GRACE_MS
   * after it answers, then carries on by itself. A hand `attack` or `cast` also makes its target the player's pick
   * (pickedTarget): the macro's OnlyEngaged fights it, and TargetLock puts it first. Paused or stopped routines are not
   * touched. `done`: the command's answer, when it is a promise.
   */
  handOver(what: string, done?: PromiseLike<unknown> | null): void {
    if (!this.profile || this.paused) return;
    const t = this.now();
    const h = (this.hand ??= { what, until: t, pending: 0 });
    // A command that may move you: where to stand is yours to say now (GuardWalkDistance's walk back).
    if (!HAND_STAYS.has(what)) this.vt?.leavePost();
    this.combatIdle = { since: -1, said: false };
    this.starve.end();
    if (!this.handNoted) { this.note(`holding: you took over (${what})`); this.handNoted = true; }
    h.what = what;
    h.until = Math.max(h.until, t + HAND_GRACE_MS);
    if (what === 'attack' || what === 'cast') this.handPick = this.api.selectedGuid();
    // The step under way ends at its next action; the macro's own swing wait checks isHeld().
    this.gen++;
    if (done && typeof done.then === 'function') {
      h.pending++;
      const settle = (): void => { if (this.hand === h) { h.pending = Math.max(0, h.pending - 1); h.until = Math.max(h.until, this.now() + HAND_GRACE_MS); } };
      done.then(settle, settle);
    }
  }

  /**
   * BUG.routine-use-in-flight (prod 2026-12-08 19:50Z, trace 3259f25a00880b83): a portal used from 22 m while a macro
   * ran got no teleport. ACE walked the player toward it, and three item actions sent during the walk (two Uses and a
   * PutItemInContainer) each stopped ACE's move-to chain (Player_Use.cs HandleActionUseItem → StopExistingMoveToChains;
   * the chain's callback(false) → UseDone(0)). While a Use / UseWithTarget waits for its UseDone (AgentApi.useInFlight:
   * the client's busy count, capped at BUSY_WAIT_MS), no new step starts; the run's log says so once per wait, and says
   * when the wait ends (BUG.routine-use-hold-no-end-line, 2026-12-28: with nothing to do next, "holding" stayed the last
   * line for a minute after a pet refill the server had answered in 4 s, and read as a stalled routine).
   */
  private useHeld(): boolean {
    if (!this.api.useInFlight()) {
      if (this.useHeldNoted) {
        this.useHeldNoted = false;
        const ms = this.now() - this.useHeldAt;
        if (this.profile) this.note(this.api.useUnanswered() ? `carrying on: no answer to the use after ${AgentApi.BUSY_WAIT_MS / 1000} s` : `carrying on: the use was answered (${(ms / 1000).toFixed(1)} s)`);
      }
      return false;
    }
    if (!this.useHeldNoted && this.profile) { this.useHeldNoted = true; this.useHeldAt = this.now(); this.note('holding: a use is waiting for the server\'s answer'); }
    return true;
  }
  private useHeldNoted = false;
  private useHeldAt = 0;
  private arrivalHeldNoted = false;

  /** Whether the player's own action holds the routine now (handOver). */
  isHeld(): boolean {
    const h = this.hand;
    if (!h) return false;
    if (h.pending > 0 || this.now() < h.until) return true;
    this.hand = null;
    if (this.handNoted) { this.note(`carrying on after your ${h.what}`); this.handNoted = false; }
    return false;
  }

  /**
   * While your own walk or follow holds the routine (handOver), its buffing still runs between your steps: a buff under
   * RebuffTimeRemainingSeconds is recast as you go (VTank's BuffSelfNormal alone: no fight, no loot, no route of its own).
   * A hand `follow` holds the routine until the follow ends (up to 10 minutes), and Arcanist's self buffs ran down to 15 s
   * and her banes out while she followed Bulwark from Tufa with "Arcanist fights" running (stream 2026-10-18
   * 12:19:21–12:22:34Z); the casts she then made by hand went out mid-follow without stopping it.
   */
  private buffWhileYouWalk(p: RoutineProfile): void {
    const h = this.hand;
    // A server switch waiting: no buff of the routine's own (a cast is a combat stance; DrainHandover waits it out).
    if (!h || !HAND_WALKS.has(h.what) || !p.vtank || !p.macro || this.busy || this.api.serverSwitchPending()) return;
    const st = this.settings;
    if (!truthySetting(st.EnableBuffing) || !p.modules.buffs) return;
    const t = this.now();
    if (t - this.lastStep < STEP_MS) return;
    this.lastStep = t;
    this.vt ??= new VtMacro(this.api, this.now);
    this.vt.rebuffed = () => { this.stats.rebuffs++; };
    const step = this.vt.buffDueStep(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, st, p.modules.combat && truthySetting(st.EnableCombat));
    if (!step) return;
    this.acting = `${step.label} (while you ${h.what === 'follow' ? 'follow' : 'walk'})`;
    this.busy = true;
    void this.runMacroStep({ label: this.acting, run: step.run }).finally(() => { this.busy = false; this.acting = null; });
  }

  /** The monster the player last attacked or cast at by hand while this routine ran (handOver), or null. */
  pickedTarget(): number | null { return this.handPick; }
  private hand: { what: string; until: number; pending: number } | null = null;
  private handNoted = false;
  private handPick: number | null = null;

  /** Go to a state now (an expression's setmetastate / VTank's /vt setmetastate). */
  goTo(state: string): void {
    const p = this.profile;
    if (!p || !p.states.some((s) => s.name === state)) return;
    void this.act({ kind: 'set-state', state }, p);
  }

  /** A line an expression prints for the player (echo): the run's log, and chat when the panel shows reports. */
  echo(text: string): void {
    this.note(`echo: ${text}`);
    this.report(text, 'Echo');
  }

  /** A setting as the macro and expressions see it (profile's, then set-setting's). */
  /** A setting by any spelling VirindiTank accepts (option names are case-insensitive). */
  setting(name: string): string | number | boolean | undefined { return this.settings[vtCanonicalName(name)]; }
  setSetting(name: string, value: string | number | boolean): void { this.settings[vtCanonicalName(name)] = value; }

  /** The whole log of this run (the editor's History), oldest first. */
  history(): string[] { return [...this.log]; }

  /** While paused: run the rule that would fire now, once (the editor's "Step one rule"). */
  stepOnce(): AgentResult {
    const p = this.profile;
    if (!p) return { ok: false, message: 'no routine is running' };
    if (!this.paused) return { ok: false, message: 'pause the routine to step it' };
    if (this.busy) return { ok: false, message: 'a rule is still acting' };
    const verdicts = this.dryRun();
    const at = verdicts.findIndex((v) => v.fires);
    if (at < 0) return { ok: true, message: 'no rule would fire now' };
    const rule = p.states.find((x) => x.name === this.state)!.rules[at];
    this.acting = verdicts[at].rule;
    this.busy = true;
    void this.run(rule.do, p, `${this.state}#${at}`).finally(() => { this.busy = false; this.acting = null; });
    return { ok: true, message: `stepping "${verdicts[at].rule}"` };
  }

  private enterState(name: string, rule: string | null): void {
    this.clockState();
    if (name !== this.state) { this.report(`→ ${name}`, 'MetaUpdates'); this.lastChange = { from: this.state, to: name, rule }; }
    this.state = name;
    this.eventMark = this.api.currentSeq();
    this.spent.clear();
    this.stateSince = this.now();
  }

  /** VirindiTank's /vt reverseroute [true|false]: walk the loaded route the other way (its stops move with their points); no argument flips it. */
  reverseRoute(on?: boolean): AgentResult {
    if (!this.nav) return { ok: false, message: 'no route loaded' };
    const r = this.nav.route;
    if (on !== undefined && on === this.reversed) return { ok: true, message: `route "${r.name}" ${on ? 'already reversed' : 'already walked forwards'}` };
    const last = r.points.length - 1;
    // Each point's height goes with it (VTank's Z: the storey of a dungeon point).
    this.nav.route = { ...r, points: [...r.points].reverse(), ...(r.z ? { z: [...r.z].reverse() } : {}), ...(r.stops ? { stops: r.stops.map((st) => ({ ...st, at: last - st.at })) } : {}) };
    this.nav.i = Math.max(0, last - this.nav.i);
    this.reversed = !this.reversed;
    return { ok: true, message: `route "${r.name}" reversed` };
  }
  /** Whether /vt reverseroute has the loaded route reversed (/vt reverseroutequery). */
  reversed = false;

  /**
   * VirindiTank's current-waypoint arrow: the loaded route walks next to its
   * point nearest the character. Circular routes only, as in VTank.
   */
  setNearestWaypoint(): AgentResult {
    if (!this.nav) return { ok: false, message: 'no route loaded' };
    if (this.nav.route.mode !== 'circular') return { ok: false, message: 'the current waypoint is set on circular routes only' };
    const me = this.api.self();
    if (!me) return { ok: false, message: 'your position is not known yet' };
    let best = -1;
    let bestD = Infinity;
    this.nav.route.points.forEach((pt, i) => {
      const g = parseMapCoords(pt);
      if (!g) return;
      const d = Math.hypot(g.x - me.pos.x, g.y - me.pos.y);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best < 0) return { ok: false, message: 'the route has no points' };
    this.nav.i = best;
    this.nav.done = false;
    this.note(`route "${this.nav.route.name}": next point ${best + 1}, the nearest (${Math.round(bestD)} m)`);
    return { ok: true, message: `next point ${best + 1}` };
  }

  /** VirindiTank's Force Buff / Cancel Force Buff (a profile with its tabs). */
  forceBuff(): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    if (!this.profile.vtank) return { ok: false, message: 'Force Buff works with the VirindiTank tabs\' buffs' };
    this.vt ??= new VtMacro(this.api, this.now);
    this.vt.forceBuff();
    this.note('force buff');
    return { ok: true, message: 'force buff: recasting every buff' };
  }
  cancelForceBuff(): AgentResult {
    this.vt?.cancelForceBuff();
    this.note('force buff cancelled');
    return { ok: true, message: 'force buff cancelled' };
  }

  /**
   * VirindiTank's "Loot this Container" hotkey (its changelog, 0.3.1.11x): the container you have open, else
   * the selected corpse or chest, looted with the profile's loot rules, as the macro loots its own corpses.
   * Paused or not, it runs as soon as the macro is between actions.
   */
  lootThis(): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    const guid = this.api.openContainerGuid() ?? this.api.selectedGuid();
    if (guid === null) return { ok: false, message: 'Open or select a corpse or chest first.' };
    this.lootThisGuid = guid;
    this.note(`loot this container: ${guid >>> 0}`);
    return { ok: true, message: 'looting this container' };
  }
  private lootThisGuid: number | null = null;

  /** Put the running routine in a state by hand (VirindiTank's Current State menu). */
  setState(name: string): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    if (!this.profile.states.some((s) => s.name === name)) return { ok: false, message: `no state "${name}"` };
    this.enterState(name, null);
    this.note(`state set to "${name}" by hand`);
    return { ok: true, message: `→ "${name}"` };
  }

  /**
   * Take the player's edits while running (VirindiTank applies every change
   * at once): the new rules, routes and loot; the run keeps its state,
   * loaded route, stats, module switches and settings (those change through
   * setSetting, as the window and the meta's Set VT Option do).
   */
  update(given: RoutineProfile): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    const profile = normalizeRoutineProfile(given);
    if (profile.name !== this.profile.name) return { ok: false, message: `"${profile.name}" is not the running routine` };
    const modules = this.profile.modules;
    const before = this.profile.lootSet;
    this.profile = { ...profile, modules: { ...modules } };
    if (this.vt) this.vt.buffPass = [];
    // The loot set in use stays loaded, with its edits (before 2026-10-11 an edit while running put the
    // profile's own rules back in its place); choosing another Looting profile loads that one, as VTank's dropdown does.
    const set = profile.lootSet !== before ? profile.lootSet ?? null : this.activeLootSet;
    if (set !== null && profile.lootSets?.[set]) { this.profile.loot = profile.lootSets[set]; this.activeLootSet = set; } else this.activeLootSet = null;
    if (!profile.states.some((s) => s.name === this.state)) this.enterState(profile.initialState, null);
    // VirindiTank's Auto-Navigation dropdown (and the Route tab's first Add, which makes "Route 1" the profile's route)
    // load that route into the running macro. Before 2026-11-07 an edit only refreshed a route already loaded, so a
    // route recorded with Run Macro already on was never walked: "once I hit enable navigation the toon just stands
    // there" (BUG.vtank-nav-stands-still). A route a meta loaded (Load Embedded Navroute) stays until the profile's changes.
    if (profile.navRoute !== this.navFromProfile) {
      this.navFromProfile = profile.navRoute;
      const r = profile.navRoute ? profile.routes.find((x) => x.name === profile.navRoute) : undefined;
      this.reversed = false;
      this.nav = r ? this.loadNav(r) : null;
      this.navFails = 0;
      this.note(r ? `route "${r.name}" loaded (${r.points.length} points)` : 'no route loaded');
    } else if (this.nav) {
      const r = profile.routes.find((x) => x.name === this.nav!.route.name);
      if (!r) this.nav = null;
      else {
        // An empty route is done at once (nothing to walk); waypoints added to it since start it from the nearest one.
        const empty = r.mode !== 'follow' && r.points.length === 0;
        const refilled = this.nav.empty && !empty;
        this.nav = refilled ? this.loadNav(r) : { ...this.nav, route: r, i: Math.min(this.nav.i, Math.max(0, r.points.length - 1)), done: this.nav.done || empty, empty }; // a Follow route has no points and never ends
      }
    } else if (profile.navRoute) {
      // The profile's route didn't exist at the start (or was removed and is back): load it now.
      const r = profile.routes.find((x) => x.name === profile.navRoute);
      if (r) this.nav = this.loadNav(r);
    }
    this.spent.clear();
    this.resting.clear();
    return { ok: true, message: `updated "${profile.name}"` };
  }

  /** Turn one module of the running profile on or off (this run only). */
  setModule(module: keyof RoutineProfile['modules'], on: boolean): AgentResult {
    if (!this.profile) return { ok: false, message: 'no routine is running' };
    this.profile.modules[module] = on;
    this.note(`${module} ${on ? 'on' : 'off'}`);
    return { ok: true, message: `${module} ${on ? 'on' : 'off'}` };
  }

  /** The running profile (with this run's module switches), or null. */
  current(): RoutineProfile | null { return this.profile; }

  /** What this run has done; xpGained and state times are as of now. */
  statsNow(): RoutineStats {
    if (this.stats.endedAt !== undefined) return { ...this.stats, stateTime: { ...this.stats.stateTime } };
    this.clockState();
    const xp = this.api.self()?.xp?.total;
    return { ...this.stats, xpGained: this.stats.startedAt !== null && xp !== undefined ? Math.max(0, xp - this.xpAtStart) : this.stats.xpGained, stateTime: { ...this.stats.stateTime } };
  }

  /** Clear the counters (the Stats tab's Reset); the run goes on. */
  resetStats(): void {
    this.stats = { ...emptyStats(), startedAt: this.profile ? this.now() : null };
    this.stateClock = this.now();
    this.xpAtStart = this.api.self()?.xp?.total ?? 0;
  }

  private clockState(): void {
    if (!this.profile || this.paused) { this.stateClock = this.now(); return; }
    const t = this.now();
    this.stats.stateTime[this.state] = (this.stats.stateTime[this.state] ?? 0) + (t - this.stateClock);
    this.stateClock = t;
  }

  /** The buff set the macro keeps up (setting BuffSet), if it names one of the profile's. */
  private macroBuffSet(): RoutineProfile['buffSets'][number] | null {
    // A dry run of a profile that isn't running reads that profile's own settings.
    const p = this.checking ?? this.profile;
    const name = p && p !== this.profile ? { ...MACRO_DEFAULTS, ...(p.settings ?? {}) }.BuffSet : this.settings.BuffSet;
    return (name && p?.buffSets.find((b) => b.name === name)) || null;
  }

  /** The macro buff set's spells that are off or within its rebuff window. */
  private buffsDue(): string[] {
    const set = this.macroBuffSet();
    if (!set) return [];
    const active = this.facts.activeSpells();
    return set.spells.filter((sp) => (active.find((x) => x.name.toLowerCase() === sp.spell.toLowerCase())?.remaining ?? 0) < (set.rebuffBelowSeconds ?? 60)).map((sp) => sp.spell);
  }

  /** You, as loot rules' character requirements see you. */
  private lootCharacter(): LootCharacter {
    return {
      freeSlots: this.facts.freePackSlots(),
      level: this.api.self()?.level ?? 0,
      skill: (id) => this.facts.skill?.(id) ?? null,
    };
  }

  private report(text: string, category?: VtVcsCategory): void {
    try { this.onReport?.(text, category); } catch { /* a report never stops the routine */ }
  }

  private note(s: string, wallMs = Date.now()): void {
    this.log.push(`${new Date(wallMs).toISOString().slice(11, 19)} ${s}`);
    if (this.log.length > 60) this.log.shift();
  }

  /**
   * A macro step's log line, stamped when the step began, with "(took N s)" when it ran MACRO_STEP_TOOK_MS or more.
   * Stamped at its end, a bolt's line came 4–9 s after the "turning to face" before it (the cast's whole wind-up, flight
   * and the server's UseDone), and read as a 5–9 s wait before each bolt (Arcanist, Aerbax Haven, 2026-10-18 06:21–07:14Z).
   */
  private runMacroStep(step: VtStep, fights: RoutineProfile | null = null): Promise<void> {
    const at = this.now(), wall = Date.now();
    return step.run().then((r) => {
      const took = this.now() - at;
      // A refusal's reason is on the lines under "X not cast" (the server's words): kept, as the list cast keeps it.
      this.note(`${step.label}: ${RoutineEngine.resultLine(r)}${RoutineEngine.missedCastNote(r)}${took >= RoutineEngine.MACRO_STEP_TOOK_MS ? ` (took ${(took / 1000).toFixed(1)} s)` : ''}`, wall);
      if (fights) this.watchStarved(fights, step, r, at);
    }).catch((e) => this.failed('macro', e, step.label));
  }

  /**
   * A step that ran this long (ms) or more says how long. Before 2026-10-18 only 2 s or more did, and a rebuff round of
   * eleven self buffs read as cut short: nine said no time, each a level I–III self buff of under 2 s (they went out 1.5 s apart) that landed (they
   * showed 23m+ left six minutes on), and only the two Aura V casts, 3.4 s, passed the bar (Arcanist, Aerbax Haven,
   * 19:21:09–28Z). Every cast takes longer than this; an instant step (a log note) says nothing.
   */
  static readonly MACRO_STEP_TOOK_MS = 500;

  /**
   * A cast step whose spell went out but did not take (a fizzle, a resist, an immune target), said on its log line: only
   * the reply's head ("casting Flame Bane V on yourself") was logged, so a fizzled bane and its recast read as the same
   * spell cast twice for nothing ("Arcanist fights", 09:17:52 and 09:17:56, the first "Your spell fizzled.", Aerbax Haven,
   * 2026-10-18). Empty when it took or the step was no cast.
   */
  /**
   * A step's answer for the log on one line: its first line, but a refusal's reason too ("X not cast" with the server's
   * words on the lines under it, AgentApi.castFailReason). A cast that went out ("casting X …") keeps its first line;
   * missedCastNote says a fizzle or resist.
   */
  static resultLine(r: AgentResult): string {
    const first = r.message.split('\n')[0];
    return r.ok || /^casting /.test(first) ? first : AgentApi.castFailReason(r.message);
  }

  static missedCastNote(r: AgentResult): string {
    const line = r.message.split('\n').slice(1).map((l) => l.trim()).find((l) => /\byour spell fizzled\b|\bresists your spell\b|^you fail to affect\b/i.test(l));
    return line ? `: did not take (${line.replace(/\.$/, '')})` : '';
  }

  // ── conditions ──

  /** Whether a condition holds now, and a short reason (for dry runs and traces). */
  check(c: RoutineCondition, obs: AgentObservation): { ok: boolean; why: string } {
    const me = obs.me;
    const pct = (v: { cur: number; max: number }): number => (v.max ? (v.cur / v.max) * 100 : 100);
    // What the client knows within `meters` of you: the shared observation (RULE_SIGHT_M, 60 objects) when it covers
    // that, else the condition's own range. Each condition reaches as far as it says, up to the objects the server has
    // sent (ACE ObjectMaint: a creature first reaches the client within 112.5 m, then stays while in your landblock or
    // the 8 around it); a 500 m one read only 120 m before (my-corpse-within, 2026-10-13).
    const within = (meters: number): AgentObject[] => (meters <= RULE_SIGHT_M && obs.nearby.length >= obs.nearbyTotal
      ? obs.nearby.filter((o) => o.dist <= meters) : this.api.nearby(meters));
    const monstersWithin = (meters: number): AgentObject[] => within(meters).filter((o) => o.kind === 'monster' && inMonsterRange(o, meters)).sort((a, b) => straightDist(a) - straightDist(b));
    const monsters = (names?: string[], meters = 60) => monstersWithin(meters).filter((o) => (!names?.length || names.some((n) => o.name.toLowerCase().includes(n.toLowerCase()))));
    switch (c.kind) {
      case 'always': return { ok: true, why: 'always' };
      case 'vital-below': case 'vital-above': {
        if (!me) return { ok: false, why: 'not in world' };
        const p = Math.round(pct(me[c.vital]));
        const ok = c.kind === 'vital-below' ? p < c.percent : p > c.percent;
        return { ok, why: `${c.vital} ${p}%` };
      }
      case 'monster-within': case 'no-monster-within': {
        const m = monsters(c.names, c.meters);
        const ok = c.kind === 'monster-within' ? m.length > 0 : m.length === 0;
        return { ok, why: m.length ? `${m[0].name} at ${Math.round(straightDist(m[0]) * 10) / 10} m` : `none within ${c.meters} m` };
      }
      case 'buff-missing': {
        const on = this.facts.activeSpells().find((s) => s.name.toLowerCase() === c.spell.toLowerCase());
        return { ok: !on, why: on ? `${c.spell} on (${Math.round(on.remaining)} s left)` : `${c.spell} not on` };
      }
      case 'need-buff': {
        const due = this.buffsDue();
        return { ok: due.length > 0, why: due.length ? `${due[0]} needs a rebuff` : this.macroBuffSet() ? 'buffs all up' : 'no buff set chosen' };
      }
      case 'free-slots-below': { const n = this.facts.freePackSlots(); return { ok: n < c.slots, why: `${n} free main-pack slots` }; }
      case 'item-count-below': { const n = this.facts.itemCount(c.item); return { ok: n < c.count, why: `${n} ${c.item}` }; }
      case 'burden-above': { const b = Math.round(this.facts.burdenPercent()); return { ok: b > c.percent, why: `burden ${b}%` }; }
      case 'unassigned-xp-above': { const x = me?.xp?.unassigned ?? 0; return { ok: x > c.xp, why: `${x.toLocaleString()} unassigned XP` }; }
      case 'unsupported': return { ok: false, why: `can't run: ${c.what}` };
      case 'landblock': { const cell = me ? parseInt(me.cell, 16) >>> 0 : 0; return { ok: ((cell & 0xffff0000) >>> 0) === ((c.landblock & 0xffff0000) >>> 0), why: `in 0x${(cell >>> 0).toString(16).toUpperCase()}` }; }
      case 'landcell': { const cell = me ? parseInt(me.cell, 16) >>> 0 : 0; return { ok: (cell >>> 0) === (c.cell >>> 0), why: `in 0x${(cell >>> 0).toString(16).toUpperCase()}` }; }
      case 'portal-entered': { const hit = this.api.eventsSince(this.eventMark).some((e) => e.type === 'portal' && /entered/.test(e.text)); return { ok: hit, why: hit ? 'entered portal space' : 'no portal since' }; }
      case 'portal-exited': { const hit = this.api.eventsSince(this.eventMark).some((e) => e.type === 'portal' && /arrived/.test(e.text)); return { ok: hit, why: hit ? 'came out of portal space' : 'no arrival since' }; }
      case 'died': { const hit = this.api.eventsSince(this.eventMark).some((e) => e.type === 'death'); return { ok: hit, why: hit ? 'you died' : 'no death since' }; }
      case 'vendor-open': case 'vendor-closed': { const open = this.api.vendorOpen(); return { ok: c.kind === 'vendor-open' ? open : !open, why: open ? 'a vendor is open' : 'no vendor open' }; }
      case 'route-done': { const done = !this.nav || this.nav.done; return { ok: done, why: !this.nav ? 'no route loaded' : done ? `"${this.nav.route.name}" finished` : `"${this.nav.route.name}" point ${this.nav.i + 1} of ${this.nav.route.points.length}` }; }
      case 'spell-time-at-least': {
        // By id (an imported meta) or by name; the longest-lasting layer counts.
        const label = c.spell || `spell ${c.spellId}`;
        const on = this.facts.activeSpells().filter((x) => (c.spellId ? x.spellId === c.spellId : x.name.toLowerCase() === c.spell.toLowerCase())).sort((a, b) => b.remaining - a.remaining)[0];
        const left = on ? (on.remaining < 0 ? Infinity : on.remaining) : 0;
        return { ok: left >= c.seconds, why: on ? `${label} ${on.remaining < 0 ? 'lasts' : `${Math.round(left)} s left`}` : `${label} not on` };
      }
      case 'seconds-in-state-persistent': { const s = (this.now() - this.stateSince) / 1000; return { ok: s >= c.seconds, why: `${Math.round(s)} s in "${this.state}"` }; }
      case 'monster-priority-count': {
        const rows = (this.checking ?? this.profile)?.vtank?.monsters;
        if (!rows) return { ok: false, why: 'no Monsters tab in this profile' };
        const n = monstersWithin(c.meters).filter((o) => !o.dying && matchMonsterRow(rows, o, { settings: this.settings }).priority === c.priority).length;
        return { ok: n >= c.count, why: `${n} of priority ${c.priority} within ${c.meters} m` };
      }
      case 'route-distance-at-least': {
        if (!this.nav || !me) return { ok: false, why: !this.nav ? 'no route loaded' : 'not in world' };
        const pts = this.nav.route.points.map(parseMapCoords).filter((x): x is NonNullable<typeof x> => !!x);
        if (!pts.length) return { ok: false, why: 'the route has no points' };
        const d = Math.min(...pts.map((g) => Math.hypot(g.x - me.pos.x, g.y - me.pos.y)));
        return { ok: d >= c.meters, why: `${Math.round(d)} m from the nearest route point` };
      }
      case 'chat-capture': {
        let re: RegExp;
        try { re = new RegExp(c.pattern, 'i'); } catch { return { ok: false, why: `bad pattern /${c.pattern}/` }; }
        for (const e of this.api.eventsSince(this.chatSeq)) {
          if (e.type !== 'chat') continue;
          if (c.colors?.length && (e.chatType === undefined || !c.colors.includes(e.chatType))) continue;
          const line = e.text.replace(/^\([a-z]+\) /, '');
          const m = re.exec(line);
          if (!m) continue;
          // The first match since the last check; its named groups become capturegroup_<name> (VTank's CMC).
          // (the running routine's checks only: a dry run of another profile sets nothing)
          if (this.checking === this.profile) {
            for (const [k, v] of Object.entries(m.groups ?? {})) this.expressions?.setVar?.(`capturegroup_${k}`, v ?? '');
            if (e.chatType !== undefined) this.expressions?.setVar?.('capturecolor', String(e.chatType));
          }
          return { ok: true, why: `chat: ${line.slice(0, 60)}` };
        }
        return { ok: false, why: 'no matching chat' };
      }
      case 'monster-count': {
        let re: RegExp;
        try { re = new RegExp(c.pattern, 'i'); } catch { return { ok: false, why: `bad pattern /${c.pattern}/` }; }
        const n = monstersWithin(c.meters).filter((o) => re.test(o.name)).length;
        return { ok: n >= c.count, why: `${n} matching within ${c.meters} m` };
      }
      // Beyond VTank, Jake 2026-10-12 (beyondVtank.ts).
      case 'attackers-at-least': {
        const att = [...this.api.attackersOfMe()];
        const names = att.map(([g]) => obs.nearby.find((o) => o.guid === g)?.name ?? `#${g.toString(16)}`);
        return { ok: att.length >= c.count, why: att.length ? `${att.length} attacking you (${names.join(', ')})` : 'nothing attacking you' };
      }
      case 'being-cast-at': {
        const secs = c.seconds ?? BEING_CAST_AT_S;
        const now = this.now();
        const hit = this.api.eventsSince(0).filter((e) => e.type === 'cast-at-you' && now - e.t <= secs * 1000).pop();
        return { ok: !!hit, why: hit ? `cast at: ${hit.text.slice(0, 60)}` : `no spell at you in ${secs} s` };
      }
      case 'no-monster-near': {
        if (!me) return { ok: false, why: 'not in world' };
        let at: { x: number; y: number } | null;
        let label: string;
        if (c.coords) { at = parseMapCoords(c.coords); label = c.coords; } else {
          const want = (c.object ?? '').toLowerCase();
          // The object wherever the client knows it, not only within the shared observation's 120 m.
          const known = obs.nearby.length >= obs.nearbyTotal && obs.nearby.some((x) => x.name.toLowerCase() === want) ? obs.nearby : this.api.nearby(Infinity);
          const o = known.find((x) => x.name.toLowerCase() === want) ?? known.find((x) => x.name.toLowerCase().includes(want));
          at = o ? objectAt(me.pos, o) : null;
          label = o ? o.name : `the ${c.object}`;
          if (!o) return { ok: false, why: `${c.object} not in sight` };
        }
        if (!at) return { ok: false, why: `can't read the coordinates "${c.coords}"` };
        // Every monster within `meters` of the point is within (your distance to it + meters) of you.
        const m = within(Math.hypot(at.x - me.pos.x, at.y - me.pos.y) + c.meters).filter((o) => o.kind === 'monster' && !o.dying).map((o) => ({ o, d: Math.hypot(objectAt(me.pos, o).x - at!.x, objectAt(me.pos, o).y - at!.y) }))
          .filter((x) => x.d <= c.meters).sort((a, b) => a.d - b.d);
        return { ok: m.length === 0, why: m.length ? `${m[0].o.name} ${Math.round(m[0].d)} m from ${label}` : `none within ${c.meters} m of ${label}` };
      }
      case 'my-corpse-within': {
        if (!me) return { ok: false, why: 'not in world' };
        const mine = `corpse of ${me.name}`.toLowerCase();
        const k = within(c.meters).find((o) => o.kind === 'corpse' && o.name.toLowerCase() === mine);
        if (k) return { ok: true, why: `your corpse ${Math.round(k.dist)} m away` };
        // Out of the client's sight: where the server said it is ("Your corpse is located at (…)").
        const told = this.api.myCorpse();
        if (!told) return { ok: false, why: `no corpse of yours within ${c.meters} m` };
        const d = Math.hypot(told.x - me.pos.x, told.y - me.pos.y);
        return { ok: d <= c.meters, why: `your corpse ${Math.round(d)} m away (where the server said it is)` };
      }
      case 'expression': {
        if (!this.expressions) return { ok: false, why: `can't run expressions yet: ${c.expr}` };
        try { const ok = this.expressions.test(c.expr); return { ok, why: `${c.expr} is ${ok}` }; } catch (e) { return { ok: false, why: `expression failed: ${(e as Error).message}` }; }
      }
      case 'chat-matches': {
        const re = new RegExp(c.pattern, 'i');
        const hit = this.api.eventsSince(this.chatSeq).find((e) => e.type === 'chat' && re.test(e.text));
        return { ok: !!hit, why: hit ? `chat: ${hit.text.slice(0, 60)}` : 'no matching chat' };
      }
      case 'near': {
        const goal = parseMapCoords(c.coords);
        if (!me || !goal) return { ok: false, why: !me ? 'not in world' : `can't read the coordinates "${c.coords}"` };
        const d = Math.hypot(goal.x - me.pos.x, goal.y - me.pos.y);
        return { ok: d <= c.meters, why: `${Math.round(d)} m from ${c.coords}` };
      }
      // VirindiTank's Seconds in State resets when the macro is switched off and on (our pause / resume).
      case 'seconds-in-state': { const s = (this.now() - Math.max(this.stateSince, this.resumedAt)) / 1000; return { ok: s >= c.seconds, why: `${Math.round(s)} s in "${this.state}"` }; }
      case 'not': {
        // Not over a check this engine can't make doesn't hold either.
        if (c.condition.kind === 'unsupported') return { ok: false, why: `can't run: not (${c.condition.what})` };
        const r = this.check(c.condition, obs);
        return { ok: !r.ok, why: `not (${r.why})` };
      }
      case 'any': {
        // An Any holds on its first branch that does; the rest are not checked.
        const whys: string[] = [];
        for (const x of c.conditions) {
          const r = this.check(x, obs);
          if (r.ok) return { ok: true, why: r.why };
          whys.push(r.why);
        }
        return { ok: false, why: c.conditions.length ? `none of (${whys.join('; ')})` : 'an empty Any never holds' };
      }
      case 'all': {
        const whys: string[] = [];
        for (const x of c.conditions) {
          const r = this.check(x, obs);
          if (!r.ok) return { ok: false, why: r.why };
          whys.push(r.why);
        }
        return { ok: true, why: whys.join('; ') || 'always' };
      }
      // A document from a newer client: a kind this one doesn't know never holds.
      default: return { ok: false, why: `unknown condition "${(c as { kind: string }).kind}"` };
    }
  }

  /**
   * The current state's rules (or, for a profile that isn't running, its
   * initial state's), each with whether it would fire and why; the first
   * `fires` is the one that runs. Acts on nothing.
   */
  dryRun(given?: RoutineProfile): Array<{ rule: string; fires: boolean; enabled: boolean; off?: boolean; why: string[] }> {
    // Every rule's conditions read the same moment (AgentApi.readScope, PERF.routine-plan-per-frame): an item count, an
    // enchantment or a meta expression's read of the pack, per condition per rule, was a fresh build of the whole list.
    return this.api.readScope(() => this.dryRunRead(given));
  }
  private dryRunRead(given?: RoutineProfile): Array<{ rule: string; fires: boolean; enabled: boolean; off?: boolean; why: string[] }> {
    // Another profile (the relay's ac_routine dryrun) is checked complete; the running one already is (start / update).
    const other = given && given !== this.profile ? normalizeRoutineProfile(given) : given;
    const p = other ?? this.profile;
    if (!p) return [];
    const obs = this.api.look({ max: 60, radius: RULE_SIGHT_M });
    const stateName = other && other !== this.profile ? other.initialState : this.state;
    const st = p.states.find((s) => s.name === stateName);
    const t = this.now();
    this.checking = p;
    try { return (st?.rules ?? []).map((r, i) => {
      const results = r.when.map((c) => this.check(c, obs));
      const enabled = !r.disabled && ruleModules(r).every((m) => p.modules[m]);
      const key = `${stateName}#${i}`;
      const restUntil = p === this.profile ? this.resting.get(key) ?? 0 : 0;
      const holds = results.every((x) => x.ok);
      // ruleFiring 'once': a rule that fired waits until its conditions have been false.
      if (p === this.profile && !holds) this.spent.delete(key);
      const spent = p === this.profile && p.ruleFiring === 'once' && this.spent.has(key);
      const rest = restUntil > t ? [`… found nothing to do last time; again in ${Math.ceil((restUntil - t) / 1000)} s`] : spent ? ['… fired; waits for its conditions to turn false'] : [];
      return { rule: r.label ?? `rule ${i + 1}`, fires: enabled && !rest.length && holds, enabled, ...(r.disabled ? { off: true } : {}), why: [...results.map((x) => `${x.ok ? '✓' : '✗'} ${x.why}`), ...rest] };
    }); } finally { this.checking = null; }
  }

  /**
   * The macro settings profile the player has selected while no routine runs
   * (the VirindiTank window's Macro Settings for the character in the world;
   * main.ts wires it). VTank's M. Charges When Off keeps worn items topped up
   * with it while Run Macro is off.
   */
  standby: (() => RoutineProfile | null) | null = null;
  /** When the stand-by profile was last asked for (tick). */
  private standbyAt = -Infinity;

  /**
   * What the macro does while switched off (paused, stopped, or never started):
   * M. Charges When Off, VirindiTank's RefillWornMana with the Consumables
   * tab's stones and charges. Nothing else runs while off (VTank documents no
   * other upkeep; docs/vtank-macro-behavior.md §1).
   */
  private offUpkeep(p: RoutineProfile, settings: Record<string, string | number | boolean>): void {
    // PERF.routine-standby-upkeep (2026-12-08): what it does is decided by the settings before anything is read (the
    // manaStep's own RefillWornMana check, here first), and the dead check reads only that (api.self() built the whole
    // observation of you: the pack's trade notes and every side pack's name, a full inventory rebuild each, ~25 ms a step
    // on a GTX 1050 laptop with Run Macro off).
    if (!p.vtank || !truthySetting(settings.ManaChargesWhenOff) || !truthySetting(settings.RefillWornMana) || this.now() - this.lastStep < STEP_MS) return;
    this.lastStep = this.now();
    if (this.api.selfDead()) return;
    this.vt ??= new VtMacro(this.api, this.now);
    const m = this.vt.manaStep(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, settings);
    if (m) { this.busy = true; void m.run().then((r) => this.note(`${m.label}: ${RoutineEngine.resultLine(r)}`)).finally(() => { this.busy = false; }); }
  }

  /**
   * A tick that threw (BUG.routine-partial-profile-crash): main.ts sends it to the page's error reporter. Called once
   * per distinct message a page.
   */
  onFault: ((e: unknown) => void) | null = null;
  private faultsSaid = new Set<string>();

  /**
   * Called from the agent API's tick (~10 Hz); evaluates at most every half second. Never throws: a fault in the
   * run's own step stops the run, said in chat and the run's log, and is reported once (tickFault). Before 2026-11-09
   * a throw here left the page's frame step every tick, skipping the rest of that frame (the world's step and draw).
   */
  tick(): void {
    this.tickMs.fill(0);
    this.tickDepth = 0;
    this.tickLast = this.tickClock();
    try { this.tickStep(); } catch (e) { this.tickFault(e); }
    this.tickMs[ROUTINE_PHASE.other] += this.tickClock() - this.tickLast;
  }

  /**
   * PERF.routine-phase-split — the last tick's ms by part (telemetry/MainThreadCost.ts ROUTINE_PHASES order), filled by
   * tick(): the frame's phase timing adds them up (AgentApi.tick hands them on). They sum to the tick's own time.
   */
  readonly tickMs = new Float64Array(ROUTINE_PHASES.length);
  /** The clock the parts are timed on (the page's performance.now()); tests set their own. */
  tickClock: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  private tickLast = 0;
  private tickDepth = 0;
  /** Run `f` as part `phase` of this tick (a part inside another counts in the outer one). */
  private part<T>(phase: number, f: () => T): T {
    if (this.tickDepth > 0) return f();
    const t0 = this.tickClock();
    this.tickMs[ROUTINE_PHASE.other] += t0 - this.tickLast;
    this.tickDepth++;
    try { return f(); } finally {
      this.tickDepth--;
      const t1 = this.tickClock();
      this.tickMs[phase] += t1 - t0;
      this.tickLast = t1;
    }
  }

  private tickFault(e: unknown): void {
    const msg = String((e as Error)?.message ?? e);
    if (!this.faultsSaid.has(msg)) {
      this.faultsSaid.add(msg);
      try { this.onFault?.(e); } catch { /* the reporter's fault stays its own */ }
    }
    // Whatever was marked as acting didn't start.
    this.busy = false;
    this.acting = null;
    const p = this.profile;
    if (!p) return; // the stand-by upkeep: reported, and tried again at its next step
    this.failed('tick', e);
    this.report(`Stopped "${p.name}": it hit an error (${msg}). Check the profile in the VirindiTank window, then start it again.`, 'Errors');
    try { this.stop(`stopped: error (${msg})`, 'fault'); } catch { this.profile = null; }
  }

  private tickStep(): void {
    const p = this.profile;
    if (!p) {
      if (this.busy || this.useHeld()) return;
      // Run Macro never on, or stopped (StopMacroOnDeath): the stand-by profile's upkeep. Its upkeep steps at most every
      // STEP_MS, so the stand-by profile is asked for no more often: the window's answer read the character's name off a
      // full observation, every frame, for every automation player not running a macro (PERF.agent-tick-cost, 2026-10-21).
      const t = this.now();
      if (t - this.standbyAt < STEP_MS) return;
      this.standbyAt = t;
      this.part(ROUTINE_PHASE.upkeep, () => {
        const got = this.standby?.() ?? null;
        const sb = got ? normalizeRoutineProfile(got) : null;
        if (sb) this.offUpkeep(sb, standbySettings(sb));
      });
      return;
    }
    this.part(ROUTINE_PHASE.nav, () => {
      if (!this.paused) this.watchLeader(p);
      this.watchNavIdle(p);
    });
    if (this.diedStep(p)) return;
    if (this.busy) return;
    // A use waiting for the server's answer (yours by hand, Claude's, or this routine's own portal, door or NPC): nothing
    // that sends an item action starts until it is answered (BUG.routine-use-in-flight).
    const useHeld = this.useHeld();
    if (this.lootThisGuid !== null && !useHeld) {
      const guid = this.lootThisGuid;
      this.lootThisGuid = null;
      const at = this.api.look({ radius: 60, max: 60 }).nearby.find((o) => o.guid === guid);
      this.busy = true;
      void this.lootOne({ guid, dist: at?.dist ?? 0, dz: at?.dz ?? 0, ...(at ? { name: at.name } : {}) }, p)
        .then((r) => this.report(`Loot this Container: ${r.message}`))
        .catch((e) => this.failed('loot', e))
        .finally(() => { this.busy = false; });
      return;
    }
    if (this.paused) { if (!useHeld) this.part(ROUTINE_PHASE.upkeep, () => this.offUpkeep(p, this.settings)); return; }
    if (this.isHeld()) { this.part(ROUTINE_PHASE.plan, () => this.buffWhileYouWalk(p)); return; }
    const t = this.now();
    if (t - this.lastStep < STEP_MS) return;
    this.lastStep = t;
    const me = this.api.self();
    // The floor hurts: off it before any heal, loot, buff, fight or rule.
    if (!useHeld && this.hazardStep()) return;
    // A bridge deploy waiting for a calm moment, and the run already yielding for it (begun in a lull: switchLull).
    if (this.switchHold && this.serverSwitchStep(p, me)) return;
    if (this.watchdog && me) {
      // Where you are (global metres), indoors and in dungeons too: the radar's text (me.coords) is the 24 m cell and
      // none at all indoors, so a watchdog in a dungeon never sampled.
      const g = me.pos;
      const w = this.watchdog;
      w.samples.push({ t, x: g.x, y: g.y });
      while (w.samples.length && t - w.samples[0].t > w.seconds * 1000) w.samples.shift();
      const first = w.samples[0];
      if (first && t - first.t >= w.seconds * 1000 - STEP_MS && Math.hypot(g.x - first.x, g.y - first.y) < w.meters) {
        const target = w.state;
        this.watchdog = null;
        this.note(`watchdog: no ${w.meters} m in ${w.seconds} s → "${target}"`);
        void this.act({ kind: 'set-state', state: target }, p);
        return;
      }
    }
    // After the watchdog's state change.
    if (useHeld) return;
    // Enable Meta off (VirindiTank): the rules don't run; the macro still does.
    if (!truthySetting(this.settings.EnableMeta)) { if (p.macro) this.macroStep(p); else if (!this.part(ROUTINE_PHASE.loot, () => this.lootUpkeep(p))) this.switchLull(p); return; }
    const verdicts = this.part(ROUTINE_PHASE.meta, () => this.dryRun());
    const at = verdicts.findIndex((v) => v.fires);
    // No rule acting: the macro, or (a rules-only profile) the loot's salvaging.
    if (at < 0) { if (p.macro) this.macroStep(p); else if (!this.part(ROUTINE_PHASE.loot, () => this.lootUpkeep(p))) this.switchLull(p); return; }
    const rule = p.states.find((s) => s.name === this.state)!.rules[at];
    const key = `${this.state}#${at}`;
    if (p.ruleFiring === 'once') this.spent.add(key);
    this.acting = verdicts[at].rule;
    this.combatIdle = { since: -1, said: false };
    this.busy = true;
    this.chatSeq = this.api.currentSeq();
    this.eventMark = this.api.currentSeq();
    const began = this.now(), work = ruleWork(rule, verdicts[at].rule);
    void this.run(rule.do, p, key).then(() => { if (work) this.watchStarved(p, work, null, began); }).catch((e) => this.failed('rule', e)).finally(() => { this.busy = false; this.acting = null; });
  }

  /** After a step off that found no way out, the next try waits this long (ms). */
  static readonly HAZARD_RETRY_MS = 10_000;
  /** This many steps off within a minute: the route or the fight keeps going back in, and the run says so. */
  static readonly HAZARD_REPEATS = 4;
  private hazardTryAt = -Infinity;
  private hazardSaidAt = -Infinity;
  private hazardOffs: number[] = [];

  /** Whether this run takes the body off a floor that hurts by itself now (AgentApi then raises no alarm for it). */
  stepsOff(): boolean { return !!this.profile && !this.paused && !this.isHeld() && this.now() >= this.hazardTryAt; }

  /** The floor hurts where you stand, and this run may try to leave it now (no try just failed): what it is doing gives way. */
  private hazardDue(): boolean { return this.now() >= this.hazardTryAt && !!this.api.hazardStanding(); }

  /**
   * Standing where the floor hurts (agent/hazards.ts): step off (AgentApi.stepOffHazard, the walk's own mover) before
   * anything else. A Matron Hive hunt healed and fought on in an acid pool from 218 health to 92 (JawnTide,
   * 2026-12-29). Not while you act (isHeld and a pause come first), nor on a walk through. With no way out it says so and
   * goes on with its heals, trying again every HAZARD_RETRY_MS.
   */
  private hazardStep(): boolean {
    if (this.now() < this.hazardTryAt) return false;
    const k = this.api.hazardStanding();
    if (!k) return false;
    const name = this.profile!.name;
    this.acting = `step off the ${k.what}`;
    this.busy = true;
    this.api.stopAttacking();
    void this.api.stepOffHazard().then((r) => {
      this.note(`the floor hurts (${hazardText(k)}): ${r.message}`);
      const t = this.now();
      if (r.noWay) {
        this.hazardTryAt = t + RoutineEngine.HAZARD_RETRY_MS;
        if (t - this.hazardSaidAt >= 60_000) { this.hazardSaidAt = t; this.report(r.message, 'Warnings'); this.api.routineEvent(`your routine "${name}" ${r.message}`); }
        return;
      }
      if (!r.ok) return;
      this.hazardOffs = [...this.hazardOffs.filter((x) => t - x < 60_000), t];
      if (this.hazardOffs.length >= RoutineEngine.HAZARD_REPEATS && t - this.hazardSaidAt >= 60_000) {
        this.hazardSaidAt = t;
        this.api.routineEvent(`your routine "${name}" stepped off the ${k.what} ${this.hazardOffs.length} times in a minute: its route or its fight keeps going back in. Move the hunt or its route`);
      }
    }).catch((e) => this.failed('macro', e, 'step off')).finally(() => { this.busy = false; this.acting = null; });
    return true;
  }

  /**
   * Your death, before anything that holds the routine: a step under way, a pause, a use waiting, your own hand. By the
   * API's count of deaths, not only by finding you dead now: the check used to sit after those, so a death during the
   * player's own walk was over (respawned) before the routine looked, and it rebuffed as they ran from the lifestone
   * (2026-12-24). True: this tick is the death's (stopped, or holding still until you are back).
   */
  private diedStep(p: RoutineProfile): boolean {
    const dead = this.api.selfDead();
    const died = this.api.deaths() !== this.deathMark;
    if (!dead && !died) { this.deadSeen = false; return false; }
    this.deathMark = this.api.deaths();
    // A routine with its own death rules (VTank's "Character death") handles it; otherwise stop.
    if (usesCondition(p, 'died')) return false;
    if (!this.deadSeen) { this.deadSeen = true; this.stats.deaths++; }
    // StopMacroOnDeath (VTank, on by default): stop; off: hold still until you're back.
    if (truthySetting(this.settings.StopMacroOnDeath)) {
      this.report(`You died: stopped "${p.name}"`, 'Errors');
      this.stop('stopped: you died', 'died');
      return true;
    }
    return dead;
  }

  /**
   * VirindiTank's macro, when no rule acts: fight what's within Monster
   * Range, run toward what's within Approach (with navigation on), loot once
   * the area is clear (first, with Boost Loot Priority), keep the buffs up,
   * walk the loaded route (before fighting, with Boost Nav. Priority), and
   * drop to peace when there's nothing to do (Peace Mode When Idle).
   */
  private macroStep(p: RoutineProfile): void {
    this.fightsLeft = [];
    this.leftAlone = [];
    this.stepIsNote = false;
    this.macroPass(p);
    this.watchCombatIdle(p);
  }

  private macroPass(p: RoutineProfile): void {
    // In portal space the client refuses every stance change, cast and use. Asked anyway, four refused changes to magic
    // mode read as "the server keeps refusing magic mode" and left spells out for the first minute of a run started, or
    // still going, at an arrival (BUG.routine-no-spells-after-portal). The meta's rules still run (tickStep).
    if (this.api.currentScreen() === 'portal-space') { this.navWhy = null; this.navStill = null; return; }
    // The server holds the arrival: no fight, cast or walk can work, and standing here is no fault of the route's. A
    // meta's own rules still run (tickStep), so one that recalls can get out.
    const held = this.api.arrivalHeldText() !== null;
    if (held !== this.arrivalHeldNoted) { this.arrivalHeldNoted = held; this.note(held ? 'holding still: the server has not finished your arrival (still in the portal bubbles)' : 'carrying on: the server let you in'); }
    if (held) { this.navWhy = null; this.navStill = null; return; }
    const st = this.settings;
    const range = Math.max(0, Number(st.AttackDistance) || 0);
    const approach = Math.max(0, Number(st.ApproachDistance) || 0);
    const reach = this.corpseReach();
    const obs = this.part(ROUTINE_PHASE.scan, () => this.api.look({ radius: Math.max(range, approach, reach, 20), max: 30 }));
    const combat = truthySetting(st.EnableCombat) && p.modules.combat;
    const looting = truthySetting(st.EnableLooting) && p.modules.looting;
    const navOn = truthySetting(st.EnableNav) && p.modules.navigation && !!this.nav && !this.nav.done && this.now() >= this.navHeldUntil;
    this.navWhy = truthySetting(st.EnableNav) ? this.part(ROUTINE_PHASE.nav, () => this.navBlocked(p)) : null;
    const monsters = obs.nearby.filter((o) => o.kind === 'monster' && !o.dying && (!this.hold || !obs.me || holdAllows(this.hold, obs.me.pos, o)));
    // One the macro has nothing to do about now holds up no loot: what the planners leave out (blacklisted, given up on for
    // a line of fire, its row's priority -1: VtMacro.setAside), or (no VirindiTank tabs) what attack-nearest can't attack.
    const chaseBars = !p.vtank && beyondSetting(st, 'SkipUnreachableMonsters');
    const aside = (o: { guid: number }): boolean => (!p.vtank && !!this.api.hazardBar(o.guid)) || (p.vtank ? !!this.vt?.setAside(o.guid)
      : (this.attackBarred.get(o.guid)?.until ?? 0) > this.now() || (chaseBars && !!this.api.meleeChaseBar(o.guid)));
    const inRange = combat && monsters.some((o) => inMonsterRange(o, range) && !aside(o));
    // Read after the pass (watchCombatIdle): whom it left standing there, had it nothing to do.
    if (combat) {
      this.fightsLeft = monsters.filter((o) => inMonsterRange(o, range) && (!!o.attackingYou || !aside(o)));
      this.leftAlone = monsters.filter((o) => inMonsterRange(o, range) && !o.attackingYou && aside(o));
    }
    // One set aside that only its height puts out of range (the floor below) is not walked to either.
    const near = combat && truthySetting(st.EnableNav) && approach > range ? monsters.filter((o) => !inMonsterRange(o, range) && straightDist(o) <= approach && (o.dist > range || !aside(o)) && (this.approachBarred.get(o.guid) ?? 0) <= this.now()).sort((a, b) => straightDist(a) - straightDist(b))[0] : undefined;
    const buffsOn = truthySetting(st.EnableBuffing) && p.modules.buffs;
    const setDue = (): boolean => buffsOn && this.now() >= this.buffSetMisses.until && this.part(ROUTINE_PHASE.plan, () => this.buffsDue().length) > 0;
    if (navOn && truthySetting(st.NavPriorityBoost)) {
      // Boosted above Attack, under recharge and BuffSelfNormal (VTank's rule order): walked first of all, a boosted route
      // never healed or rebuffed.
      const vt = p.vtank ? (this.vt = this.vtReady()) : null;
      const step = vt ? this.part(ROUTINE_PHASE.plan, () => vt.decide(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, st, { combat, buffing: buffsOn, idle: false, boostedNav: true })) : null;
      if (step || (!vt && setDue())) {
        this.acting = step?.label ?? 'macro';
        this.busy = true;
        void (step ? this.runMacroStep(step) : this.run([{ kind: 'cast-buffs', set: this.macroBuffSet()!.name }], p)).finally(() => { this.busy = false; this.acting = null; });
      } else this.part(ROUTINE_PHASE.nav, () => void this.walkNav());
      return;
    }
    const steps: RoutineAction[] = [];
    const lootDue = this.part(ROUTINE_PHASE.loot, () => {
      // Loot Only Rare Corpses: only after the server's "<you> has discovered the <rare>!" (ACE Corpse.EnterWorld).
      const myName = obs.me?.name;
      for (const e of this.api.eventsSince(this.rareMark)) {
        this.rareMark = Math.max(this.rareMark, e.seq);
        if (myName && e.type === 'chat' && e.text.replace(/^\([a-z]+\) /, '').startsWith(`${myName} has discovered the `)) { this.rarePending = true; this.rareAt = this.now(); }
      }
      // A kill is loot to fetch until its own corpse is looted (one try per corpse), so every kill of a ring or arc gets looted;
      // with LootFellowCorpses / LootAllCorpses, so is another's corpse once VTank may take it (corpseBook.ts).
      if (looting) { this.loot.book.observe(obs.nearby.filter((o) => o.kind === 'corpse').map((o) => o.guid), this.now(), this.loot.settings(st)); this.loot.watchFellowship(); }
      return looting && this.macroLootDue(obs.nearby, reach);
    });
    // A profile with VirindiTank's tabs: its planners decide recharge, combat and buffs (vtMacro.ts).
    if (p.vtank) {
      this.vt = this.vtReady();
      // A corpse of ours waiting and nothing in range: only recharging comes before the loot (buffs wait for idle);
      // with Boost Loot Priority it comes first outright.
      if (lootDue && truthySetting(st.LootPriorityBoost) && !inRange) { /* loot first, below */ } else {
        const vt = this.vt;
        const step = this.part(ROUTINE_PHASE.plan, () => vt.decide(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, st, { combat, buffing: buffsOn && !(lootDue && !inRange), idle: !inRange && !lootDue }));
        if (step) {
          this.stepIsNote = !!step.note;
          this.acting = step.label;
          this.busy = true;
          void this.runMacroStep(step, p).finally(() => { this.busy = false; this.acting = null; });
          return;
        }
      }
      // Salvage (the Salvage loot action, then CombineSalvage) before the next corpse, as VTank's loot pass does.
      if (!inRange && this.part(ROUTINE_PHASE.loot, () => this.lootUpkeep(p))) return;
      if (lootDue && !inRange) steps.push({ kind: 'loot-nearby', meters: reach });
      else if (!inRange && !near && (truthySetting(st.AutoStack) || truthySetting(st.AutoCram))) {
        // Enable Autostack / Autocram: one pack tidy-up at a time when nothing else is to do; the next waits for the server's answer.
        const t = this.part(ROUTINE_PHASE.loot, () => this.tidy.step({ autostack: truthySetting(st.AutoStack), autocram: truthySetting(st.AutoCram) }));
        if (t.text) this.note(t.text);
        if (t.kind === 'moved' || t.kind === 'abandoned') return;
      }
      if (steps.length) { /* loot below */ } else if (near) {
        this.acting = `approach ${near.name}`;
        this.busy = true;
        void this.api.walkTo(near.guid, { within: RoutineEngine.approachWithin(range), timeoutMs: 30_000 }).then((r) => this.noteApproach(near.guid, r, range)).finally(() => { this.busy = false; this.acting = null; });
        return;
      }
      // A lull the macro has anyway (nothing in range, no loot, no buff due): where a server switch's yield begins.
      if (!steps.length && !inRange && this.switchLull(p)) return;
      if (!steps.length && navOn) { this.part(ROUTINE_PHASE.nav, () => void this.walkNav()); return; }
      if (!steps.length) {
        // VTank's last rules: RandomHelperBuffs, then Peace Mode When Idle (through the macro's mode gate).
        const vp = p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> };
        const vt = this.vt;
        const last = this.part(ROUTINE_PHASE.plan, () => (p.modules.buffs ? vt.helperStep(vp, st) : null) ?? (truthySetting(st.IdlePeaceMode) ? vt.peaceStep(vp, st) : null));
        if (last) {
          this.acting = last.label;
          this.busy = true;
          void this.runMacroStep(last).finally(() => { this.busy = false; this.acting = null; });
        }
        return;
      }
      this.acting = 'macro';
      this.busy = true;
      const looting3 = steps.some((x) => x.kind === 'loot-nearby');
      void this.run(steps, p).finally(() => { if (looting3) this.rarePending = false; this.busy = false; this.acting = null; });
      return;
    }
    if (inRange) {
      if (lootDue && truthySetting(st.LootPriorityBoost)) steps.push({ kind: 'loot-nearby', meters: reach });
      steps.push({ kind: 'attack-nearest', meters: range });
      this.starve.end();
    } else if (near) {
      // Approach: run at it until it is within Monster Range.
      this.acting = `approach ${near.name}`;
      this.busy = true;
      void this.api.walkTo(near.guid, { within: RoutineEngine.approachWithin(range), timeoutMs: 30_000 }).then((r) => { this.noteApproach(near.guid, r, range); this.note(`approach ${near.name}: ${r.message.split('\n')[0]}`); }).finally(() => { this.busy = false; this.acting = null; });
      return;
    } else if (this.part(ROUTINE_PHASE.loot, () => this.lootUpkeep(p))) {
      return;
    } else if (lootDue) {
      steps.push({ kind: 'loot-nearby', meters: reach });
    } else if (setDue()) {
      steps.push({ kind: 'cast-buffs', set: this.macroBuffSet()!.name });
    }
    if (!steps.length && this.switchLull(p)) return;
    if (!steps.length && navOn) { this.part(ROUTINE_PHASE.nav, () => void this.walkNav()); return; }
    if (!steps.length) {
      const mode = obs.me?.combatMode;
      if (truthySetting(st.IdlePeaceMode) && mode && mode !== 'peace' && mode !== 'unknown') void this.act({ kind: 'combat-mode', mode: 'peace' }, p);
      return;
    }
    this.acting = 'macro';
    this.busy = true;
    const looting2 = steps.some((x) => x.kind === 'loot-nearby');
    void this.run(steps, p).finally(() => { if (looting2) this.rarePending = false; this.busy = false; this.acting = null; });
  }

  /** Monsters an approach (Approach box) found no way to: until when it isn't tried again, so the loot and the route go on. */
  private approachBarred = new Map<number, number>();
  static readonly APPROACH_BARRED_MS = 30_000;
  /**
   * How near an approach walks for its monster to be in range. walkTo measures a goal of RANGED_WITHIN_M or more in a
   * straight line, a nearer one along the ground with up to FLOOR_APART_M of height beside it, so that height is left room for.
   */
  static approachWithin(range: number): number {
    const at = range - 0.5;
    return Math.max(1, at >= AgentApi.RANGED_WITHIN_M ? at : Math.min(at, Math.sqrt(Math.max(0, range ** 2 - AgentApi.FLOOR_APART_M ** 2))));
  }
  private noteApproach(guid: number, r: AgentResult, range: number): void {
    for (const [g, until] of this.approachBarred) if (until <= this.now()) this.approachBarred.delete(g);
    // Stopped for a fight or by another order is no failure to get there.
    // Beside it and its height alone keeps it out of a short Monster Range: walking there again changes nothing.
    const o = r.ok ? this.api.nearby(range).find((x) => x.guid === guid) : undefined;
    if (o && !inMonsterRange(o, range)) { this.approachBarred.set(guid, this.now() + RoutineEngine.APPROACH_BARRED_MS); return; }
    if (!r.ok && !r.attacked && !r.aggro && !/interrupted/.test(r.message)) this.approachBarred.set(guid, this.now() + RoutineEngine.APPROACH_BARRED_MS);
  }

  /** VirindiTank's planners, wired to this run (hold-position, a server switch's targets, your hand), its kills counted. */
  private vtReady(): VtMacro {
    const vt = (this.vt ??= new VtMacro(this.api, this.now));
    vt.allowTarget = (o) => this.holdOk(o) && this.switchOk(o);
    vt.held = () => this.isHeld();
    vt.floorHurts = () => this.hazardDue();
    vt.staysPut = () => !!this.hold || !!this.switchTargets;
    vt.rebuffed = () => { this.stats.rebuffs++; };
    vt.picked = () => this.handPick;
    vt.followLeash = () => this.followLeashNow();
    vt.stayNear = () => this.leashStayNear();
    vt.onFallback = (f) => { if (this.profile) this.saySpellFallback(this.profile, f); };
    vt.fallbackTold = (k) => this.componentsOut.has(`less:${k}`);
    vt.onComponents = (have) => this.componentsCarried(have);
    vt.onPet = (event) => this.lifecycle({ type: 'pet', event });
    for (const k of vt.kills()) this.foughtDied(k.name, k.guid, k.at);
    return vt;
  }

  /** Whether a monster may be fought while the run holds for a server switch (always, with no switch waiting). */
  private switchOk(o: { guid?: number }): boolean {
    return !this.switchTargets || (o.guid !== undefined && this.switchTargets.has(o.guid));
  }

  /**
   * A bridge deploy moves the session to the new deployment only at a calm moment (session/DrainHandover.ts: no combat
   * stance, no attack either way for 15 s, nothing chasing), and a running macro is never calm: Coldeve's macro tabs
   * took the drain's hard cut and a re-login every deploy (2026-11-07 22:41Z, 00:26Z). The yield is meant to go
   * unnoticed, as the move itself does (Jake, 2026-11-07): it begins only in a lull the run has anyway (the macro has
   * nothing in Monster Range, no loot and no buff due, so it would walk its route or idle; a rules-only routine has no
   * rule firing), never mid-fight or mid-leg; nothing is said in chat or the window (the History has it). True: the
   * yield began, and this step was its first.
   */
  private switchLull(p: RoutineProfile): boolean {
    if (this.switchHold || !this.api.serverSwitchPending()) return false;
    const me = this.api.self();
    if (!me || me.dead) return false;
    // Something is hitting or casting at you that the macro can do nothing about (set aside for want of a line of fire):
    // no lull, since the move waits for 15 s without an attack; yielding would only bar the fights it can have.
    if (this.api.look({ radius: 60, max: 40 }).nearby.some((o) => o.kind === 'monster' && !o.dying && (!!o.attackingYou || !!o.castingAtYou))) return false;
    this.switchHold = { since: this.now(), phase: 'holding' };
    this.note('server switch: yielding for it in this lull (no new pull or buff until it is done)');
    this.api.serverSwitchYield(true);
    this.serverSwitchStep(p, me);
    return true;
  }

  /**
   * One step of a server switch's yield (begun in a lull: switchLull), while the move is wanted (AgentApi.serverSwitchPending:
   * at most HANDOVER_YIELD_MAX_MS after the notice). In order: a rule healing a vital still runs; whatever comes at you is
   * fought off (safety first, and only that); a combat stance drops to peace, as Peace Mode When Idle does in a lull, and
   * the next fight's attack takes the stance back up; the run's kills are looted and salvaged; the route is walked on
   * where no monster is within Monster or Approach range (the move needs no standing still, only calm) and the point is a
   * plain one; otherwise it stands, as it would between legs. Nothing in range that isn't on you is pulled, and no buff is
   * cast (a cast is a combat stance). When the move is done (or no longer wanted) it carries on at its next step: the same
   * state, the same route point, Seconds in State counted from then as after a pause. True: this step was the yield's.
   */
  private serverSwitchStep(p: RoutineProfile, me: AgentSelf | null): boolean {
    const hold = this.switchHold;
    if (!hold) return false;
    if (!this.api.serverSwitchPending()) { this.endSwitchHold(hold); return false; }
    // Dead: the death rules and StopMacroOnDeath above; the move waits for you to be back anyway.
    if (!me || me.dead) return true;
    const st = this.settings;
    const range = Math.max(0, Number(st.AttackDistance) || 0);
    const approach = Math.max(0, Number(st.ApproachDistance) || 0);
    const reach = this.corpseReach();
    const obs = this.api.look({ radius: Math.max(range, approach, reach, 60), max: 40 });
    const live = obs.nearby.filter((o) => o.kind === 'monster' && !o.dying);
    const vt = p.vtank && p.macro ? this.vtReady() : null;
    // Safety first: a rule healing a vital under its mark still runs (VirindiTank's planners do their own recharge below).
    if (!p.vtank && truthySetting(st.EnableMeta)) {
      const at = this.dryRun().findIndex((v) => v.fires);
      const rule = at >= 0 ? p.states.find((x) => x.name === this.state)?.rules[at] : undefined;
      if (rule && ruleModules(rule).includes('vitals')) {
        this.acting = rule.label ?? `rule ${at + 1}`;
        this.busy = true;
        void this.run(rule.do, p, `${this.state}#${at}`).catch((e) => this.failed('rule', e)).finally(() => { this.busy = false; this.acting = null; });
        return true;
      }
    }
    // On you: attacking you, coming at you (and able to reach you), casting at you.
    const threats = live.filter((o) => !!o.attackingYou || (!!o.comingAtYou && !o.comingAtYouStuck) || !!o.castingAtYou);
    const combat = truthySetting(st.EnableCombat) && p.modules.combat;
    if (threats.length && combat) {
      hold.phase = 'defending';
      this.switchTargets = new Set(threats.map((o) => o.guid));
      const said = `server switch: ${threats.map((o) => o.name).join(', ')} on you: fighting it off first`;
      if (!this.log.at(-1)?.endsWith(said)) this.note(said);
      if (vt) {
        const step = vt.decide(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, st, { combat: true, buffing: false, idle: false });
        if (step) {
          this.acting = step.label;
          this.busy = true;
          void this.runMacroStep(step, p).finally(() => { this.busy = false; this.acting = null; });
          return true;
        }
      } else if (threats.some((o) => inMonsterRange(o, range))) {
        this.acting = 'macro';
        this.busy = true;
        void this.run([{ kind: 'attack-nearest', meters: range }], p).catch((e) => this.failed('rule', e)).finally(() => { this.busy = false; this.acting = null; });
        return true;
      }
      // Hitting you from beyond Monster Range (a caster, an archer): to within range of it, as the macro's approach.
      const far = threats.filter((o) => !inMonsterRange(o, range) && (!!o.attackingYou || !!o.castingAtYou)).sort((a, b) => straightDist(a) - straightDist(b))[0];
      if (far && range > 0) {
        this.acting = `approach ${far.name}`;
        this.busy = true;
        void this.api.walkTo(far.guid, { within: RoutineEngine.approachWithin(range), timeoutMs: 30_000 }).finally(() => { this.busy = false; this.acting = null; });
        return true;
      }
      // Under attack and nothing to do about it: the move can't come while it lasts, so the run goes on as with no switch
      // waiting (it stood 60 s under a Priest's bolts from behind a wall: JawnTide 2026-12-27 13:50Z). The next lull yields again.
      const stuck = threats.filter((o) => !!o.attackingYou || !!o.castingAtYou);
      if (stuck.length) {
        this.note(`server switch: nothing to do about ${stuck.map((o) => o.name).join(', ')} from here: not waiting under fire`);
        this.endSwitchHold(hold);
        return false;
      }
      return true;
    }
    this.switchTargets = null;
    // Nothing on you: peace (a combat stance holds the move back), as Peace Mode When Idle does in a lull.
    const mode = me.combatMode;
    if (mode !== 'peace' && mode !== 'unknown') {
      hold.phase = 'peace';
      this.acting = 'peace mode';
      this.busy = true;
      void this.act({ kind: 'combat-mode', mode: 'peace' }, p).catch((e) => this.failed('rule', e)).finally(() => { this.busy = false; this.acting = null; });
      return true;
    }
    // The run's own kills (a fight off during the yield leaves corpses): looted and salvaged as ever.
    const looting = truthySetting(st.EnableLooting) && p.modules.looting;
    if (looting) { this.loot.book.observe(obs.nearby.filter((o) => o.kind === 'corpse').map((o) => o.guid), this.now(), this.loot.settings(st)); this.loot.watchFellowship(); }
    const lootDue = looting && this.macroLootDue(obs.nearby, reach);
    if (this.lootUpkeep(p)) { hold.phase = 'looting'; return true; }
    if (lootDue) {
      hold.phase = 'looting';
      this.acting = 'macro';
      this.busy = true;
      void this.run([{ kind: 'loot-nearby', meters: reach }], p).catch((e) => this.failed('loot', e)).finally(() => { this.rarePending = false; this.busy = false; this.acting = null; });
      return true;
    }
    // The route, where nothing is near enough to pull or be pulled by: a plain point's leg, or the Follow.
    const navOn = p.macro && truthySetting(st.EnableNav) && p.modules.navigation && !!this.nav && !this.nav.done && this.now() >= this.navHeldUntil;
    const clear = !live.some((o) => inMonsterRange(o, Math.max(range, approach)));
    if (navOn && clear) {
      const n = this.nav!;
      const plain = n.route.mode === 'follow' || (walksTo(n.route, n.i) && !stopsAt(n.route, n.i).length);
      if (plain) {
        hold.phase = 'walking';
        void this.walkNav();
        return true;
      }
    }
    if (hold.phase !== 'holding') this.note('server switch: at peace, standing until it is done');
    hold.phase = 'holding';
    return true;
  }

  /** The server switch is over (moved, or no longer waited for): carry on where the run was. */
  private endSwitchHold(h: { since: number }): void {
    this.switchHold = null;
    this.switchTargets = null;
    const t = this.now();
    // Seconds in State, the watchdog and the nav-idle watch count from here, as after a pause.
    this.resumedAt = t;
    this.navStill = null;
    if (this.watchdog) this.watchdog.samples = [];
    const s = Math.round((t - h.since) / 1000);
    const where = this.nav && !this.nav.done ? `, route "${this.nav.route.name}" point ${this.nav.i + 1}` : '';
    this.note(`server switch: over after ${s} s; carrying on in "${this.state}"${where}`);
    this.api.serverSwitchYield(false);
  }

  /**
   * How far the macro goes for a corpse (VTank, MOSS CorpseApproach): arm's reach (CORPSE_OPEN_RANGE_M), or out to
   * CorpseApproachRange-Max when that is further (the Options tab's Approach box sets it too: vtLinkedSettings).
   */
  private corpseReach(): number {
    return Math.max(CORPSE_OPEN_RANGE_M, Number(this.settings['CorpseApproachRange-Max']) || 0);
  }

  /**
   * LootFellowCorpses / LootAllCorpses: some corpse within reach still to look at, or that VTank may take now. Either
   * way, a corpse its description names as your own kill that isn't looted or set aside (one the server refused a
   * while, "in use", is looted once it may be tried again, after its kill's two minutes too).
   */
  private othersDue(nearby: ReadonlyArray<{ guid: number; kind: string; dist: number; dz: number }>, reach: number): boolean {
    const bs = this.loot.settings(this.settings);
    const me = this.api.self()?.name ?? '';
    const book = this.loot.book;
    const t = this.now();
    if (!bs.lootAll && !bs.lootFellow) return nearby.some((o) => o.kind === 'corpse' && straightDist(o) <= reach && book.isOwn(o.guid, me) && !book.skipped(o.guid, t, bs) && !this.api.hazardAtObject(o.guid));
    const ctx = { me, fellows: this.loot.fellows(), settings: bs, now: t };
    return nearby.some((o) => o.kind === 'corpse' && straightDist(o) <= reach && !book.skipped(o.guid, t, bs) && !this.api.hazardAtObject(o.guid)
      && (book.needsDescription(o.guid) || book.mayLoot(o.guid, ctx) === true));
  }

  /** A corpse in sight its description names as your own kill, not looted and not set aside now. */
  private ownDue(me: string, meters: number): boolean {
    const bs = this.loot.settings(this.settings);
    const book = this.loot.book;
    return this.api.look({ radius: meters, max: 30 }).nearby.some((o) => o.kind === 'corpse' && straightDist(o) <= meters && book.isOwn(o.guid, me) && !book.skipped(o.guid, this.now(), bs) && !this.api.hazardAtObject(o.guid));
  }

  /**
   * Between corpses, VTank's loot pass: read an unknown scroll it took, drain a donor into a stone (lootExtras.ts),
   * then salvage. Only with looting on (the macro's Enable Looting too). True when it started a step.
   */
  private lootUpkeep(p: RoutineProfile): boolean {
    if (p.modules.looting && !(p.macro && !truthySetting(this.settings.EnableLooting))) {
      const step = this.loot.step(p.vtank?.consumables ?? [], this.settings);
      if (step) {
        this.busy = true;
        this.acting = step.label;
        void this.runMacroStep(step).finally(() => { this.busy = false; this.acting = null; });
        return true;
      }
    }
    return this.salvageUpkeep(p);
  }

  /**
   * VirindiTank's /vt testitem: what the loot rules would do with the selected item were it on a corpse
   * (examining it first, quietly, for rules that need its properties). `rules`: the window's loot rules; else the run's.
   */
  async testItem(rules?: LootRule[]): Promise<string[]> {
    const g = this.api.selectedGuid();
    if (g === null) return ['TestItem: select an item first.'];
    const carried = this.api.inventory().find((i) => i.guid === g);
    const o = this.api.look({ max: 60, radius: 200 }).nearby.find((x) => x.guid === g);
    // An item in an open corpse or chest is no world object: the open container's listing names it and its type.
    if (!carried && !o && !this.api.openContainerItem(g)) return ['TestItem: select an item first.'];
    const r = await this.api.appraise(g, { quiet: true });
    // Read once the examination is in: until its create lands the listing has no name or type to judge.
    const lying = carried || o ? null : this.api.openContainerItem(g);
    const name = carried?.name ?? o?.name ?? lying?.name;
    if (!name || name === UNNAMED_ITEM) return ["TestItem: the server has not sent this item's name yet; try again in a moment."];
    const facts = r.ok ? { ...appraisalFacts(r.message), ...(r.data ? { props: r.data as ItemProps } : {}) } : {};
    const type = carried?.type ?? (carried?.itemType !== undefined ? itemTypeLabel(carried.itemType) : lying?.itemType ? itemTypeLabel(lying.itemType) : undefined);
    const rule = lootRuleFor(rules ?? this.profile?.loot ?? [], { name, ...(type ? { type } : {}), ...(carried?.value !== undefined ? { value: carried.value } : {}), ...(carried?.burden !== undefined ? { burden: carried.burden } : {}), palettes: this.api.itemPalettes(g), ...facts }, this.lootCharacter());
    return [testItemLine(name, rule && rule.action !== 'ignore' ? { action: rule.action, rule: rule.label ?? rule.action } : null)];
  }

  /** VirindiTank's /vt propertydump: the selected item's raw properties, as its examination gave them. */
  async propertyDump(): Promise<string[]> {
    const g = this.api.selectedGuid();
    if (g === null) return ['propertydump: select something first.'];
    const r = await this.api.appraise(g, { quiet: true });
    const name = this.api.inventory().find((i) => i.guid === g)?.name ?? this.api.look({ max: 60, radius: 200 }).nearby.find((x) => x.guid === g)?.name ?? `#${g.toString(16)}`;
    if (!r.ok) return [`propertydump: ${r.message}`];
    return propertyDumpLines(name, (r.data ?? this.api.itemData(g)) as ItemProps | null);
  }

  /** The SalvageCombine bands in use: the loaded loot set's, else the profile's own, else VTClassic's defaults. */
  private salvageBands(p: RoutineProfile): SalvageCombine {
    if (this.activeLootSet !== null) return p.salvageCombineSets?.[this.activeLootSet] ?? SALVAGE_COMBINE_DEFAULTS;
    return p.salvageCombine ?? SALVAGE_COMBINE_DEFAULTS;
  }

  /**
   * VirindiTank's salvaging, with looting on, between corpses (docs/vtank-parity-gaps.md §3.1;
   * macro/salvagePlan.ts): first each item a Salvage rule took goes into the Ust, one at a time, through
   * the salvage panel's own action (never a tinkered, retained or worn one; a missing Ust is said once);
   * then, with CombineSalvage, partial bags of one material in one workmanship band are combined. Only
   * where the era can salvage (none in 1999: EraFeatures). True when it started a step (the engine is busy).
   */
  private salvageUpkeep(p: RoutineProfile): boolean {
    // Looting on: the module, and for the macro its Enable Looting (a rules-only profile loots by its rules' loot-nearby).
    if (!p.modules.looting || (p.macro && !truthySetting(this.settings.EnableLooting))) return false;
    if (!this.api.canSalvage()) { this.toSalvage.clear(); return false; }
    const inv = this.api.inventory();
    const carried = new Map(inv.map((i) => [i.guid, i]));
    for (const g of [...this.toSalvage.keys()]) if (!carried.has(g)) this.toSalvage.delete(g);
    const ust = findUst(inv.map((i) => ({ ...i, equipped: i.where === 'equipped' })));
    if (this.toSalvage.size) {
      if (!ust) {
        if (!this.warnedNoUst) { this.warnedNoUst = true; this.report('No Ust in your inventory: items marked for salvage are kept until you carry one.', 'Warnings'); this.note('salvage: waiting for a Ust'); }
      } else {
        this.warnedNoUst = false;
        for (const [g, m] of this.toSalvage) {
          const item = { ...carried.get(g)!, equipped: carried.get(g)!.where === 'equipped' };
          // Whether it was tinkered (or retained) is in its appraisal: look first, quietly.
          const props = this.api.itemData(g);
          if (!props) {
            if (m.askedAt === undefined) { m.askedAt = this.now(); void this.api.appraise(g, { quiet: true }); return false; }
            if (this.now() - m.askedAt < SALVAGE_EXAMINE_MS) return false;
          }
          const why = props ? salvageRefusal(item, props) : 'its appraisal never came';
          if (why) { this.toSalvage.delete(g); this.report(`Kept ${m.name} unsalvaged: ${why}`, 'Warnings'); this.note(`salvage: kept ${m.name}: ${why}`); continue; }
          this.busy = true;
          this.acting = `salvage ${m.name}`;
          void this.api.salvage(ust.guid, [g]).then((r) => {
            this.note(`salvage ${m.name}: ${r.message}`);
            if (r.ok) { this.toSalvage.delete(g); this.report(`Salvaged ${m.name}`); return; }
            if (++m.tries >= SALVAGE_TRIES) { this.toSalvage.delete(g); this.report(`Kept ${m.name} unsalvaged: ${r.message}`, 'Warnings'); }
          }).finally(() => { this.busy = false; this.acting = null; });
          return true;
        }
      }
    }
    if (!ust || !truthySetting(this.settings.CombineSalvage)) return false;
    const plan = planSalvageCombine(inv.map((i) => ({ ...i, equipped: i.where === 'equipped' })), this.salvageBands(p), this.combineSkip);
    if (!plan) return false;
    this.busy = true;
    this.acting = 'combine salvage';
    void this.api.salvage(ust.guid, plan.guids).then((r) => {
      this.note(`combine salvage (${plan.names.join(', ')}): ${r.message}`);
      if (r.ok) { for (const g of plan.guids) this.combineTries.delete(g); return; }
      const first = plan.guids[0];
      const n = (this.combineTries.get(first) ?? 0) + 1;
      this.combineTries.set(first, n);
      if (n >= COMBINE_TRIES) { this.combineSkip.add(first); this.combineTries.delete(first); this.note(`combine salvage: gave up on ${plan.names[0]}`); }
    }).finally(() => { this.busy = false; this.acting = null; });
    return true;
  }

  /** Items a Sell by Loot Rules said it kept (heldBack). */
  private readonly sellHeld = new Set<number>();

  /**
   * Kills whose corpse is still to loot: the last two minutes', not looted yet. With Loot Only Rare
   * Corpses, only those around your latest rare announcement (VTank describes corpses that appeared
   * from RARE_LEAD_MS before it; MOSS Looting.CorpseScan).
   */
  private killsToLoot(): RoutineEngine['kills'] {
    const rareOnly = truthySetting(this.settings.LootOnlyRareCorpses);
    return this.kills.filter((k) => k.name && !k.looted && this.now() - k.at < 120_000 && (!rareOnly || k.at >= this.rareAt - RARE_LEAD_MS));
  }

  /**
   * BUG.routine-loot-misses-same-name-corpse (2027-01-01) — ties each of `corpses` (those in reach) to the kill it is of.
   * A corpse's name says only the kind of monster, so an older corpse of that name (looted, a stranger's, left in a pool)
   * used to stand in for the one still to come: the server makes it once the death motion has played (ACE
   * Creature_Death.cs Die → CreateCorpse), a second or two after the kill. A kill's corpse is one that came into view after it
   * (KILL_CORPSE_LEAD_MS allows for a death settled late), that no other kill has and that isn't done with; of several kills,
   * the last before it came. One whose description then names someone else is let go, and its kill is not waited for again.
   */
  private matchCorpses(corpses: ReadonlyArray<{ guid: number; name: string }>): void {
    const book = this.loot.book;
    const me = this.api.self()?.name ?? '';
    const notMine = (g: number): boolean => book.killer(g) !== undefined && !book.isOwn(g, me);
    for (const k of this.kills) if (k.corpse !== undefined && !k.looted && notMine(k.corpse)) { k.corpse = undefined; k.looked = true; }
    const taken = new Set(this.kills.map((k) => k.corpse));
    const fresh = corpses.filter((c) => !taken.has(c.guid) && !book.done(c.guid) && !notMine(c.guid))
      // Back in view after a while, it is no new corpse: the book's first sight of it counts too.
      .map((c) => ({ ...c, at: Math.min(this.api.corpseAppearedAt(c.guid) ?? -Infinity, this.now() - book.age(c.guid, this.now())) }))
      .sort((a, b) => a.at - b.at);
    for (const c of fresh) {
      const open = this.kills.filter((k) => k.corpse === undefined && !k.looted && isCorpseOf(c.name, k.name) && k.at <= c.at + KILL_CORPSE_LEAD_MS);
      const before = open.filter((k) => k.at <= c.at);
      const k = before.length ? before.reduce((a, b) => (b.at > a.at ? b : a)) : open.reduce<typeof open[number] | undefined>((a, b) => (!a || b.at < a.at ? b : a), undefined);
      if (k) k.corpse = c.guid;
    }
  }

  /**
   * The kills there is something to do about now, of the corpses in reach: one whose corpse may be tried, or one whose
   * corpse is still to be waited for. Not one whose corpse is set aside (refused a moment ago), nor one already waited for
   * (a monster that leaves none, a kill out of reach): that would be two minutes of looks at nothing.
   */
  private killsDue(corpses: ReadonlyArray<{ guid: number; name: string }>): RoutineEngine['kills'] {
    this.matchCorpses(corpses);
    const bs = this.loot.settings(this.settings);
    return this.killsToLoot().filter((k) => (k.corpse === undefined ? !k.looked
      : corpses.some((c) => c.guid === k.corpse) && !this.loot.book.skipped(k.corpse, this.now(), bs)));
  }

  /** Whether the macro's loot pass has something to do: a kill of ours, or another's corpse VirindiTank may take. */
  private macroLootDue(nearby: ReadonlyArray<{ guid: number; name: string; kind: string; dist: number; dz: number }>, reach: number): boolean {
    if (truthySetting(this.settings.LootOnlyRareCorpses)) return this.rarePending;
    return this.killsDue(nearby.filter((o) => o.kind === 'corpse' && straightDist(o) <= reach)).length > 0 || this.othersDue(nearby, reach);
  }

  /**
   * The macro's power bar for a swing at `m` (VirindiTank's AutoAttackPower / UseRecklessness,
   * attackPower.ts): the element its Monsters-tab row wants, the wielded weapon's examination.
   */
  private macroAttackPower(p: RoutineProfile, m: { guid: number; name: string; dist: number; relBearing: number }): number | 'bar' {
    const items: PowerItem[] = this.api.inventory().filter((i) => i.where === 'equipped').map((i) => {
      const d = this.api.itemData(i.guid);
      return { guid: i.guid, name: i.name, equipped: true, ...(i.slot ? { slot: i.slot } : {}), ...(i.itemType ? { itemType: i.itemType } : {}), ...(d ? { ints: d.int } : {}) };
    });
    for (const i of powerItemsToExamine(items)) if (!this.powerAsked.has(i.guid)) { this.powerAsked.add(i.guid); void this.api.appraise(i.guid, { quiet: true }); }
    const damage = p.vtank ? matchMonsterRow(p.vtank.monsters, m, { settings: this.settings })?.damage ?? VT_DAMAGE.Auto : VT_DAMAGE.Auto;
    return autoAttackPower({ element: swingElement(damage, wieldedPair(items).weapon), items, settings: this.settings, skills: this.api.skillList() });
  }

  /**
   * A route as the macro starts it (VirindiTank, at Run Macro and at a route load): circular and linear
   * routes start at the point nearest you that you could be at; a once route at its head.
   */
  private loadNav(route: Route): { route: Route; i: number; dir: 1 | -1; done: boolean; empty: boolean } {
    const me = this.api.self();
    const i = me && route.points.length ? nearestStart(route, me.pos) : 0;
    if (i) this.note(`route "${route.name}" starts at point ${i + 1}, the nearest`);
    const empty = route.mode !== 'follow' && route.points.length === 0;
    if (route.mode === 'follow' && !route.follow) this.report(`Route "${route.name}" is a Follow route with nobody to follow; standing still. Set who: select them and press Add on the Route tab, or the route's "follow" field.`, 'Warnings');
    return { route, i, dir: 1, done: empty, empty };
  }

  /** What the route steps need from the engine (routeNodes.ts). */
  private nodeCtx(p: RoutineProfile): NodeCtx {
    const gen = this.gen;
    return { api: this.api, now: this.now, sleep, alive: () => this.profile === p && !this.stopRequested && this.gen === gen };
  }

  /**
   * One visit to a route point, as VirindiTank makes it: a plain point or a checkpoint is walked to (first
   * past any door on the way, with OpenDoors; not at all while it is beyond NavFarStopRange); then its
   * steps run where you are, waiting for what they start (a recall's or portal's trip, an NPC's reply,
   * the server confirming a checkpoint). `advance`: the route moves on (false: this point again next time).
   */
  private async visitPoint(route: Route, i: number, within: number): Promise<{ advance: boolean; ok: boolean; message: string }> {
    const p = this.profile;
    if (!p) return { advance: false, ok: false, message: 'stopped' };
    const pt = route.points[i];
    const st = this.settings;
    if (walksTo(route, i)) {
      const g = parseMapCoords(pt);
      const me = this.api.self();
      if (g && me) {
        // NavFarStopRange: a point this far off is no leg to walk (VTank stops navigating until you're nearer).
        const far = Number(st.NavFarStopRange);
        const d = Math.hypot(g.x - me.pos.x, g.y - me.pos.y);
        if (Number.isFinite(far) && far > 0 && d > far) {
          const key = `${route.name}#${i}`;
          if (this.farHeld !== key) { this.farHeld = key; this.report(`Navigation: point ${i + 1} of "${route.name}" is ${Math.round(d)} m away, past NavFarStopRange (${Math.round(far)} m); holding`, 'Warnings'); }
          await sleep(1000);
          return { advance: false, ok: false, message: `${Math.round(d)} m off, past NavFarStopRange` };
        }
        this.farHeld = null;
        if (truthySetting(st.OpenDoors)) {
          const h = route.z?.length === route.points.length ? route.z[i] : null;
          const door = await openDoorOnTheWay(this.nodeCtx(p), { ...g, ...(typeof h === 'number' ? { dz: h * 240 - me.pos.z } : {}) }, {
            idRange: Math.max(0, Number(st.DoorIDRange) || 0), openRange: Math.max(0.5, Number(st.DoorOpenRange) || 0),
            threshold: Number(st.DoorLockpickDiffExcessThreshold) || 0, consumables: p.vtank?.consumables ?? [], skip: this.doorSkip,
          });
          if (door) { this.note(`route "${route.name}" point ${i + 1}: door: ${door.message}`); if (door.ok === false && /locked door skipped/.test(door.message)) this.report(door.message); }
        }
      }
      // VTank's height (map units: metres / 240) says which storey of a dungeon the point is on.
      const hz = route.z?.length === route.points.length ? route.z[i] : null;
      const from = this.api.self()?.pos ?? null;
      const r = await this.api.walkTo(pt, { within, timeoutMs: 90_000, ...(typeof hz === 'number' ? { z: hz * 240 } : {}) });
      const said = r.message.split('\n')[0];
      this.note(`route "${route.name}" point ${i + 1}: ${said}`);
      const to = this.api.self()?.pos ?? null;
      const moved = !!from && !!to && Math.hypot(to.x - from.x, to.y - from.y) > NAV_IDLE_M;
      this.noteNavWalk(route, i, r.ok || !from || !to || moved, moved, said);
      if (r.ok && to && this.campsAt(route, to, within)) this.navPostAt = this.now();
      // As before: a walk that didn't get there moves on without the point's steps.
      if (!r.ok || !stopsAt(route, i).length) return { advance: true, ok: r.ok, message: said };
    }
    return this.runStops(route, i, within);
  }

  /** A route point's stops (recall, pause, say, use a portal/NPC/vendor, jump), in order. */
  private async runStops(route: Route, i: number, within: number): Promise<{ advance: boolean; ok: boolean; message: string }> {
    const p = this.profile;
    if (!p) return { advance: false, ok: false, message: 'stopped' };
    let last = 'done';
    let ok = true;
    for (const a of stopsAt(route, i)) {
      if (this.profile !== p) return { advance: false, ok: false, message: 'stopped' };
      const ctx = this.nodeCtx(p);
      // The steps that wait for what they start (routeNodes.ts); the rest run as a rule's would.
      const r = a.kind === 'checkpoint' ? await runCheckpoint(ctx, route.points[i], within)
        : a.kind === 'cast' && a.target !== 'target' && isRecall(a.spell) ? await runRecall(ctx, a.spell)
        : a.kind === 'use-object' || a.kind === 'use-portal' ? await runUseStep(ctx, a, { point: route.points[i], usePortalDistance: Number(this.settings.UsePortalDistance) || 4 })
        : await this.act(a, p);
      if (!r) continue;
      // A use's reply follows on indented lines ("used X:\n  X tells you …"): keep it on the one history line.
      last = `${a.kind}: ${r.message.replace(/:?\n\s*/g, (m) => (m.startsWith(':') ? ': ' : '; ')).trim()}`;
      ok &&= r.ok;
      this.note(`route "${route.name}" point ${i + 1}: ${last}`);
      // A checkpoint the server hasn't confirmed holds the route at this point.
      if (a.kind === 'checkpoint' && !r.ok) return { advance: false, ok: false, message: last };
    }
    return { advance: true, ok, message: last };
  }

  /** What the Follow did on its own lately (a drop taken, a portal gone through after the leader), with when (engine ms). */
  private followMoves: Array<{ at: number; text: string }> = [];
  private followMoved(text: string): void {
    this.followMoves.push({ at: this.now(), text });
    if (this.followMoves.length > 8) this.followMoves.shift();
  }
  /**
   * The Follow's own moves after its leader since `t` (engine ms), oldest first: a wait that answers "nothing" says them
   * (AgentApi.wait). Arcanist walked to Bulwark by hand 14 times after his "dropping 6 m, hop after me", each after a
   * 10–15 s wait that said nothing, while her routine had already dropped after him (the hand walks took no drop:
   * 2026-10-18 19:43–20:27Z, e.g. the Follow's drop at 19:54:37, her walk_to at 19:54:46).
   */
  followMovesSince(t: number): string[] {
    return this.followMoves.filter((m) => m.at >= t).map((m) => m.text);
  }

  /**
   * A Follow route's leader, every FOLLOW_SAMPLE_MS while navigation runs:
   * record where they are (the corners of their path, for
   * FollowAroundCorners), and when they go out of sight, stop moving and
   * say so (status().follow.inSight) until they are back.
   */
  private watchLeader(p: RoutineProfile, now = false): void {
    const n = this.nav;
    if (!n || n.route.mode !== 'follow' || !n.route.follow || !truthySetting(this.settings.EnableNav) || !p.modules.navigation) { this.follow = null; return; }
    if (this.follow && this.follow.who !== n.route.follow) this.follow = null;
    const f = (this.follow ??= { who: n.route.follow, trail: [], inSight: true, sampledAt: -Infinity, walking: null });
    const t = this.now();
    if (!now && t - f.sampledAt < FOLLOW_SAMPLE_MS) return;
    f.sampledAt = t;
    const obs = this.api.look({ radius: FOLLOW_SIGHT_M, max: 100 });
    // In portal space (the Follow's own trip after them, or anyone's): nothing to see or say until you arrive.
    if (obs.screen === 'portal-space') return;
    const lead = findLeader(obs.nearby, f.who);
    // Out of the client's sight in this dungeon but placed there a moment ago: in a dungeon the client keeps only the rooms
    // in sight of yours, so a leader a floor down or round a corner drops out of `nearby` while the server still places
    // him. Walked to by the doorway route (walkNav, as plain follow and walk_to do: fellowLastSeen), not stood for.
    // Arcanist's "With Bulwark" logged "out of sight; standing still" every time he changed floors and she followed by
    // hand all segment (Mountain Keep, 2026-10-17 23:40Z–00:34Z); 7e06f9c4 had fixed the same drop in plain follow.
    // Through a portal (beyond VTank, FollowThroughPortals): the one they stood beside when the server moved them, or the
    // one near you that took you to the landblock they are in now (AgentApi.fellowPortal); walkNav takes it. Before the
    // last placement: Bulwark's re-entry spot 622 m off had no foot route from the pocket half of Aerbax Laboratory, and
    // the Follow walked at it 36 times in 20 s, each "no way on foot" (2026-10-18 14:52:14–34Z).
    const portal = this.followPortalFor(f.who, !!lead, !!obs.me);
    if (portal) {
      if (!f.portal || f.portal.guid !== portal.guid) this.note(`Follow: ${f.who} went through ${portal.name} #${portal.guid.toString(16)} (${portal.why}); following through it`);
      // A walk at them under way ends now (the next step takes the portal): it was aimed at where the server now places
      // them, in another space. Arcanist's ran 14 s at Bulwark's landing spot 27 km off after he took the Surface portal,
      // and she followed him through by hand (Aerbax Laboratory, 2026-10-18 19:59:14–28Z).
      if (f.walking && f.walking !== 'portal') { f.walking = null; this.api.stopMoving(); }
      f.portal = portal;
      f.lastSeen = null;
      f.inSight = true;
      f.trail = [];
      return;
    }
    if (f.portal) f.portal = null;
    const seen = !lead && obs.me ? this.api.fellowLastSeen(f.who) : null;
    if (seen) {
      if (!f.lastSeen) this.note(`Follow: ${f.who} is out of sight in another room; going to where they were last placed${seen.agoS !== null ? ` (${seen.agoS} s ago)` : ''}`);
      f.lastSeen = { agoS: seen.agoS };
      f.inSight = true;
      f.trail = [];
      return;
    }
    if (f.lastSeen) f.lastSeen = null;
    // Out of the client's range on the landscape (the server places a player for you only within about a landblock):
    // after them to where they were last seen, then on the way they were heading, instead of standing still. Arcanist's
    // "follow Bulwark" stood 74 s once Bulwark, 174 m ahead on the 1.7 km run to the Mountain Keep portal, left her
    // client's range ("out of sight (far away …)"), and she stopped the routine to go after him (2026-10-19 18:02:56–18:04:22Z).
    // A portal of theirs is followPortalFor's; a leader seen longer than FOLLOW_LANDSCAPE_LAST_MS ago (a recall, a logout)
    // is no lead.
    if (!lead && obs.me && !obs.me.indoors) {
      const lp = f.lastPlace;
      const elsewhere = !!obs.fellows?.find((x) => x.name.toLowerCase() === f.who.toLowerCase())?.elsewhere;
      // Only a leader who was far enough off to leave the client's range (its 3×3 landblocks): one gone from beside you
      // took a portal, recalled or logged out.
      const farOff = !!lp && Math.hypot(lp.x - obs.me.pos.x, lp.y - obs.me.pos.y) >= FOLLOW_LANDSCAPE_FAR_M;
      if (!f.landscape && lp?.outdoors && farOff && !elsewhere && t - lp.at <= FOLLOW_LANDSCAPE_LAST_MS) {
        const goals = [{ x: lp.x, y: lp.y }];
        const from = lp.from;
        const run = from ? Math.hypot(lp.x - from.x, lp.y - from.y) : 0;
        if (from && run >= 1) goals.push({ x: lp.x + ((lp.x - from.x) / run) * FOLLOW_LANDSCAPE_ON_M, y: lp.y + ((lp.y - from.y) / run) * FOLLOW_LANDSCAPE_ON_M });
        f.landscape = { goals, at: t };
        const dx = lp.x - obs.me.pos.x, dy = lp.y - obs.me.pos.y;
        this.note(`Follow: ${f.who} went out of your client's range (on the landscape the server places a player for you only within about a landblock); going after them to where they were last seen, ${Math.hypot(dx, dy).toFixed(0)} m ${compassOf(dx, dy)} (${Math.round((t - lp.at) / 1000)} s ago)${goals.length > 1 ? `, then on ${FOLLOW_LANDSCAPE_ON_M} m the way they were heading` : ''}`);
      }
      if (f.landscape?.goals.length) { f.inSight = true; f.trail = []; return; }
    }
    if (!lead || !obs.me) {
      if (f.inSight) {
        f.inSight = false;
        f.trail = [];
        this.report(`Follow: ${f.who} is out of sight; standing still`, 'Warnings');
      }
      if (f.walking) { f.walking = null; this.api.stopMoving(); }
      return;
    }
    if (!f.inSight) { f.inSight = true; this.note(`Follow: ${f.who} is in sight again`); }
    if (f.landscape) { f.landscape = null; if (f.walking === 'last-seen') { f.walking = null; this.api.stopMoving(); } }
    const at = leaderAt(obs.me.pos, lead);
    const was = f.lastPlace;
    f.lastPlace = { ...at, at: t, outdoors: !obs.me.indoors, ...(was && Math.hypot(at.x - was.x, at.y - was.y) >= FOLLOW_HEADING_M ? { from: { x: was.x, y: was.y } } : was?.from ? { from: was.from } : {}) };
    addTrailPoint(f.trail, at, obs.me.pos);
    // Running straight at them and they turned a corner: end that leg, so the next one runs their path.
    if (f.walking === 'lead' && f.trail.length > 1 && truthySetting(this.settings.FollowAroundCorners) && !obs.me.indoors) { f.walking = null; this.api.stopMoving(); }
  }

  /** A Follow walk's answer that took a drop ("on the way you dropped off a ledge (6.0 m)"): noted in the log and for waits. */
  private noteFollowDrop(message: string, who: string): void {
    const m = /dropped (off (?:a ledge|\d+ ledges) \([^)]+\))/.exec(message);
    if (!m) return;
    this.note(`Follow: dropped ${m[1]} after ${who}`);
    this.followMoved(`dropped ${m[1]} after ${who}`);
  }

  /** The portal a Follow takes after its leader (AgentApi.fellowPortal), with FollowThroughPortals on; none while they are in sight or one tried lately failed. */
  private followPortalFor(who: string, inView: boolean, placed: boolean): { guid: number; name: string; why: string } | null {
    if (inView || !placed || !beyondSetting(this.settings, 'FollowThroughPortals')) return null;
    const p = this.api.fellowPortal(who);
    if (!p) return null;
    const failed = this.followPortalFailed.get(p.guid);
    if (failed !== undefined && this.now() - failed < FOLLOW_PORTAL_RETRY_MS) return null;
    return { guid: p.guid, name: p.name, why: p.why };
  }

  /** A caster's close-in never takes you past a Follow route's leash (FollowLeash): `stayNear` for api.attack, or nothing. */
  private leashStayNear(): { stayNear?: { name: string; within: number } } {
    const n = this.nav, slack = beyondSetting(this.settings, 'FollowLeash');
    if (!n || n.done || n.route.mode !== 'follow' || !n.route.follow || !(slack > 0) || !truthySetting(this.settings.EnableNav)) return {};
    return { stayNear: { name: n.route.follow, within: Math.max(0.5, Number(this.settings.NavCloseStopRange) || 2) + slack } };
  }
  /** A caster at a dead spot, for api.attack: `stays` on a held position (no step at all), else `roams`, it may leave for open floor near by. */
  private roams(): { roams?: boolean; stays?: boolean } {
    if (this.hold || this.switchTargets) return { stays: true };
    return beyondSetting(this.settings, 'SeekLineOfFire') ? { roams: true } : {};
  }
  /** Whether the FollowLeash note was said for the leader's current time past the leash (said once each time). */
  private leashSaid = false;
  /**
   * Beyond VTank (FollowLeash, beyondVtank.ts): a Follow route's leader farther than the Follow distance
   * (NavCloseStopRange) + FollowLeash metres, in sight, or out of sight in another room of this dungeon with a last
   * placement (AgentApi.fellowLastSeen). Null when within it, or with no Follow route running (the setting at 0, navigation
   * off or held). The macro then leaves buffs and fights to the Follow (VtMacro.followLeash).
   */
  followLeashNow(): { who: string; dist: number | null; limit: number } | null {
    const n = this.nav, p = this.profile;
    const slack = beyondSetting(this.settings, 'FollowLeash');
    const off = !n || n.done || n.route.mode !== 'follow' || !n.route.follow || !p?.modules.navigation || !truthySetting(this.settings.EnableNav) || this.now() < this.navHeldUntil || !(slack > 0);
    const out = ((): { who: string; dist: number | null; limit: number } | null => {
      if (off) return null;
      const limit = Math.max(0.5, Number(this.settings.NavCloseStopRange) || 2) + slack;
      const obs = this.api.look({ radius: FOLLOW_SIGHT_M, max: 100 });
      const lead = findLeader(obs.nearby, n!.route.follow!);
      if (lead) return lead.dist > limit ? { who: lead.name, dist: lead.dist, limit } : null;
      return this.api.fellowLastSeen(n!.route.follow!) || this.followPortalFor(n!.route.follow!, false, !!obs.me) || (this.follow?.who === n!.route.follow && !!this.follow?.landscape?.goals.length) ? { who: n!.route.follow!, dist: null, limit } : null;
    })();
    if (out && !this.leashSaid) {
      this.leashSaid = true;
      this.note(`Follow: ${out.who} is ${out.dist !== null ? `${out.dist.toFixed(0)} m off` : 'out of sight in another room'}, past the ${out.limit.toFixed(0)} m leash (Follow distance ${(out.limit - slack).toFixed(0)} m + FollowLeash ${slack} m): following before buffing or fighting (unless something is hitting you)`);
    } else if (!out) this.leashSaid = false;
    return out;
  }

  /**
   * Why navigation, switched on, doesn't walk the route now (BUG.vtank-nav-stands-still); null: nothing stops it. VirindiTank
   * shows its navigation state; ours said nothing and the character stood ("once I hit enable navigation the toon just
   * stands there", Reddit 2026-11-07).
   */
  private navBlocked(p: RoutineProfile): { reason: NavIdleReason; short: string; text: string } | null {
    if (!p.modules.navigation) return { reason: 'module_off', short: 'Nav: module off', text: 'Navigation is on, but the Navigation module is switched off for this run (the Automation panel\'s Navigation switch)' };
    const n = this.nav;
    if (!n && this.approachOnly(p)) return null;
    if (!n) return { reason: 'no_route', short: 'Nav: no route loaded', text: 'Navigation is on, but no route is loaded: Add waypoints on the Route tab where you stand, or pick a route under Auto-Navigation (Profiles tab)' };
    const name = n.route.name;
    if (n.route.mode !== 'follow' && n.route.points.length === 0) return { reason: 'empty_route', short: `Nav: "${name}" has no points`, text: `Navigation is on, but route "${name}" has no waypoints: Add them on the Route tab where you stand` };
    if (n.done) return { reason: 'route_done', short: `Nav: "${name}" finished`, text: `Route "${name}" is finished: a Once route stops at its last point (set it to Circular or Linear on the Route tab to keep walking it)` };
    if (this.now() < this.navHeldUntil) return { reason: 'held', short: 'Nav: held by UtilityBelt', text: 'Navigation is held while UtilityBelt uses a vendor, portal or NPC' };
    if (this.farHeld) return { reason: 'far', short: 'Nav: next point too far', text: `Navigation is holding: point ${n.i + 1} of "${name}" is farther than NavFarStopRange (walk nearer it, or raise NavFarStopRange in Advanced Options)` };
    if (this.navFails >= Math.min(NAV_FAILS_NO_PATH, Math.max(1, n.route.points.length))) {
      return { reason: 'no_path', short: `Nav: can't reach point ${n.i + 1}`, text: `Navigation can't reach the points of "${name}": ${this.navFailMsg}` };
    }
    return null;
  }

  /** Navigation on for the approach alone (Approach past Monster Range, no route in the profile): standing until a monster comes near is its job. */
  private approachOnly(p: RoutineProfile): boolean {
    return !this.nav && !p.routes.length && (Number(this.settings.ApproachDistance) || 0) > (Number(this.settings.AttackDistance) || 0);
  }

  /** Whether a looping route has nothing to walk from `at`: all its points are plain ones within reach of it. */
  private campsAt(route: Route, at: { x: number; y: number }, within: number): boolean {
    return route.mode !== 'once' && route.points.every((pt, j) => {
      const g = walksTo(route, j) && !stopsAt(route, j).length ? parseMapCoords(pt) : null;
      return !!g && Math.hypot(g.x - at.x, g.y - at.y) <= within + NAV_IDLE_M;
    });
  }

  /**
   * A walk to a route point ended: `got` there (or moved on its way), or stood (counted toward no_path, said once).
   * `moved`: the character went somewhere. A point it already stood on is reached without walking.
   */
  private noteNavWalk(route: Route, i: number, got: boolean, moved: boolean, said: string): void {
    if (got) {
      this.navFails = 0;
      if (!moved) return;
      // Walking again: the next time it is stuck is another stall, said again.
      this.navFailSaid = false;
      for (const r of ['no_path', 'far', 'other'] as const) this.navIdleSaid.delete(r);
      return;
    }
    this.navFails++;
    this.navFailMsg = `point ${i + 1}: ${said}`;
    if (!this.navFailSaid && this.navFails >= Math.min(NAV_FAILS_NO_PATH, Math.max(1, route.points.length))) {
      this.navFailSaid = true;
      this.report(`Navigation: no walk reaches the points of "${route.name}" (${this.navFailMsg})`, 'Warnings');
    }
  }

  /** A stall in combat (watchCombatIdle): since when, and whether it was said. */
  private combatIdle: { since: number; said: boolean } = { since: -1, said: false };
  /** The monsters in Monster Range this pass was to fight, or that are hitting you, and whether its step was only a log line. */
  private fightsLeft: AgentObject[] = [];
  /** The others in Monster Range: those the macro has nothing to do about now (setAside). */
  private leftAlone: AgentObject[] = [];
  /** A stand with only those in range (noteLeftAlone): since when, and what was last said of it, when. */
  private aloneIdle = { since: -1, said: false, text: '', at: -Infinity };
  private stepIsNote = false;
  /** Monsters an attack-nearest order was refused at: until when another comes first (and, in the macro, the loot), and why. */
  private attackBarred = new Map<number, { until: number; why: string }>();

  /**
   * The same silent stand in combat (the BUG.vtank-nav-stands-still sweep): Combat on, a monster within Monster Range to
   * fight or hitting you, and nothing done for NAV_IDLE_MS. Said once a stall, with the planner's own reason for that
   * monster (VtMacro.idleWhy). A step that does something (an attack, loot, a walk) ends the stall, and so do your own
   * hand and a pause; a line for the log, or healing and buffing beside it, does not. Until 2026-12-25 it was said once a
   * RUN: a second stall, 2 minutes of a mage standing under a Gladiator's blows, went by in silence
   * (BUG.routine-idle-under-attack).
   */
  private watchCombatIdle(p: RoutineProfile): void {
    this.noteLeftAlone(p, this.fightsLeft.length ? [] : this.leftAlone);
    const left = this.fightsLeft;
    this.fightsLeft = [];
    this.leftAlone = [];
    if (this.watchComponentsOut(p, left)) return;
    if (this.busy && (this.stepIsNote || /^(?:recharge|buff)\b/.test(this.acting ?? ''))) return;
    if (this.busy || !left.length) { this.combatIdle = { since: -1, said: false }; return; }
    const t = this.now();
    if (this.combatIdle.since < 0) this.combatIdle.since = t;
    if (this.combatIdle.said || t - this.combatIdle.since < NAV_IDLE_MS) return;
    this.combatIdle.said = true;
    const [o, ...more] = left.sort((a, b) => (b.attackingYou ? 1 : 0) - (a.attackingYou ? 1 : 0) || straightDist(a) - straightDist(b));
    const why = p.vtank && this.vt ? this.vt.idleWhy(o.guid) : this.attackBarred.get(o.guid)?.why ?? this.api.meleeChaseBar(o.guid) ?? 'the macro planned no attack on it';
    const text = `Combat: ${o.name} is within Monster Range, but ${why} (#${o.guid.toString(16)}, ${o.dist.toFixed(1)} m${o.attackingYou ? ', hitting you' : ''}${more.length ? `; ${more.length} more with it` : ''})`;
    this.report(text, 'Warnings');
    this.note(`standing ${Math.round((t - this.combatIdle.since) / 1000)} s with nothing done: ${text}`);
    this.api.routineEvent(`your routine "${p.name}" stands idle. ${text}`);
  }

  /** The steps since the last attack while monsters are on you (attackStarve.ts). */
  private readonly starve = new AttackStarve();
  /** A step's line for the log, not flagged as one (VtStep.note): nothing was done. */
  private static readonly BUFF_LINE = /^buff: (?:waiting for the fight|mana short|no self version|not kept up|held:)/;

  /**
   * The other silent way not to attack: never idle, but every step something else (BUG.routine-heal-lock-silent). Counted
   * as each step ends; an attack that went out ends the count, and so do a pause and your own hand. Said in the log, the
   * chat and to a watch. Only where the run would attack: combat on, a monster on you (or a fellow) it has an attack for.
   */
  private watchStarved(p: RoutineProfile, step: Pick<VtStep, 'label' | 'does' | 'mark' | 'note'>, r: AgentResult | null, at: number): void {
    if (this.profile !== p || this.paused || this.hand) return;
    const { label } = step;
    if (step.note || RoutineEngine.BUFF_LINE.test(label)) return;
    // A fizzled, resisted or unanswered cast went out all the same.
    const refused = step.does === 'attack' && !!r && !r.ok && !r.serverSilent && !RoutineEngine.missedCastNote(r);
    if (step.does === 'attack' && !refused) { this.starve.end(); return; }
    const kind: Exclude<StarveKind, 'attack'> = refused ? 'refused' : step.does && step.does !== 'attack' ? step.does : /^(?:force )?buff\b/.test(label) ? 'buff' : 'other';
    const st = this.settings;
    // Without the macro only a rule of this state attacks: a heal rule with none beside it holds nothing up.
    const attacks = p.macro ? truthySetting(st.EnableCombat) : !!p.states.find((s) => s.name === this.state)?.rules.some((x) => !x.disabled && ruleWork(x, '')?.does === 'attack');
    if (!attacks || !p.modules.combat) { this.starve.end(); return; }
    const range = Math.max(0, Number(st.AttackDistance) || 0);
    const obs = this.api.look({ radius: Math.max(range, 20), max: 30 });
    const me = obs.me;
    if (!me || me.dead) { this.starve.end(); return; }
    const near = obs.nearby.filter((o) => o.kind === 'monster' && !o.dying && inMonsterRange(o, range));
    const vt = p.vtank ? (this.vt = this.vtReady()) : null;
    const w = vt ? vt.wantsAttack(p as RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']> }, st, near)
      : { on: near.filter((o) => (!!o.attackingYou || !!o.castingAtYou) && (this.attackBarred.get(o.guid)?.until ?? 0) <= this.now()), onFellow: [], row: '' };
    const n = w.on.length || w.onFellow.length;
    if (!n) return;
    const hold = Number(beyondSetting(st, 'FightBeforeBuffs')) || 0;
    const advice = kind === 'refused' ? `The last one: ${RoutineEngine.resultLine(r!).slice(0, 160)}`
      : kind === 'debuff' ? `Debuffs go before the attack: turn some off in the Monsters tab row "${w.row}".`
      : kind === 'switch' ? `It keeps changing: check the weapon in the Monsters tab row "${w.row}" and the Items tab.`
      : kind === 'buff' ? (vt?.forcing ? 'Force Buff goes before attacking and ends by itself.'
        : vt && w.on.length ? `Rebuffing goes before attacking, except in the first FightBeforeBuffs=${hold} s of a fight. Raise that to make room to attack.` : 'Rebuffing goes before attacking.')
      : `The last one: ${label}.`;
    const pct = (v: { cur: number; max: number }): string => `${v.cur}/${v.max} (${v.max ? Math.round((v.cur / v.max) * 100) : 0}%)`;
    const text = this.starve.add({ kind, advice, at, ...(step.mark ? { mark: step.mark } : {}) }, this.now(),
      `${n} monster${n === 1 ? '' : 's'} on ${w.on.length ? 'you' : 'your fellows'}`, `Health ${pct(me.health)}, mana ${pct(me.mana)}`);
    if (!text) return;
    this.report(text, 'Warnings');
    this.note(text);
    this.api.routineEvent(`your routine "${p.name}" is not attacking. ${text}`);
  }

  /**
   * The stand nobody is warned of: monsters in Monster Range, every one left alone for a reason of its own (behind a wall
   * and after nobody, blacklisted, a row's priority -1). A pet's fight behind a wall is one, and the log said nothing of
   * it: a mage stood 56 s with "nothing" in the log while the pet killed (JawnTide, 2026-12-28 13:30Z,
   * BUG.routine-silent-left-alone). The log only, once a stand, and not the same words again within LEFT_ALONE_SAY_MS.
   */
  private noteLeftAlone(p: RoutineProfile, alone: readonly AgentObject[]): void {
    const idle = this.aloneIdle, t = this.now();
    if (!alone.length || (this.busy && !this.stepIsNote)) { idle.since = -1; idle.said = false; return; }
    if (idle.since < 0) idle.since = t;
    if (idle.said || t - idle.since < NAV_IDLE_MS) return;
    idle.said = true;
    // By reason, the nearest first; its seconds left out, or no two stands would read the same.
    const by = new Map<string, AgentObject[]>();
    for (const o of [...alone].sort((a, b) => straightDist(a) - straightDist(b))) {
      const why = (p.vtank && this.vt ? this.vt.idleWhy(o.guid) : this.attackBarred.get(o.guid)?.why ?? this.api.meleeChaseBar(o.guid) ?? 'the macro planned no attack on it')
        .replace(/ for \d+ s more/, ' for now');
      by.set(why, [...(by.get(why) ?? []), o]);
    }
    const key = [...by.keys()].join('|');
    if (key === idle.text && t - idle.at < LEFT_ALONE_SAY_MS) return;
    idle.text = key;
    idle.at = t;
    const said = [...by].map(([why, os]) => `${os[0].name} #${os[0].guid.toString(16)}, ${os[0].dist.toFixed(1)} m${os.length > 1 ? `, and ${os.length - 1} more` : ''}: ${why}`);
    this.note(`nothing to attack for ${Math.round((t - idle.since) / 1000)} s: ${alone.length} in Monster Range left alone (${said.join('; ')})`);
  }

  /**
   * The components the run was said to be out of, with how many a cast needs: said once, until the pack holds that many
   * again. By key after what was said of it: `none:` nothing left to attack with, `less:` a weaker spell in its place.
   */
  private componentsOut = new Map<string, number>();
  /** The macro's count of the pack at each pass: a component there is enough of again is news the next time it runs out. */
  private componentsCarried(have: ReadonlyMap<string, number>): void {
    for (const [k, need] of this.componentsOut) if ((have.get(k.slice(k.indexOf(':') + 1)) ?? 0) >= need) { this.componentsOut.delete(k); this.vt?.lookAgain(); }
  }

  /**
   * The macro casts a weaker spell, uses something else or goes without, for want of components: in the log and one
   * supplies-low, once a component. Before 2026-12-26 a mage out of Pyreal Scarabs went from Force Bolt VI to V in
   * silence (BUG.agent-weaker-spell-unsaid).
   */
  private saySpellFallback(p: RoutineProfile, f: SpellFallback): void {
    for (const m of f.missing) this.componentsOut.set(`less:${componentKey(m.name)}`, m.need);
    const text = `${f.doing}: ${outOfText(f.wanted.name, f.missing)}`;
    this.note(text);
    this.api.routineFallback(p.name, text, f.wanted, f.missing.map((m) => m.name));
  }

  /**
   * The same stand when the reason is components (VtMacro.spellShort). Said once per component that runs out, not once a
   * stall: nothing changes until you carry more. Monsters hitting you with no heal spell to pay for either is a danger,
   * said at once and to every wait (AgentApi.componentsDanger, as critical health is); otherwise after NAV_IDLE_MS, as
   * any stand. Returns whether that is the reason (BUG.agent-components-run-out-unnamed).
   */
  private watchComponentsOut(p: RoutineProfile, left: readonly AgentObject[]): boolean {
    const vt = p.vtank ? this.vt : null;
    if (this.busy || !vt) return false;
    const short = left.map((o) => ({ o, s: vt.spellShort(o.guid) })).sort((a, b) => (b.o.attackingYou ? 1 : 0) - (a.o.attackingYou ? 1 : 0) || straightDist(a.o) - straightDist(b.o));
    const first = short[0];
    if (!first?.s) return false;
    const missing = first.s.missing;
    if (missing.every((m) => this.componentsOut.has(`none:${componentKey(m.name)}`))) return true;
    const t = this.now();
    if (this.combatIdle.since < 0) this.combatIdle.since = t;
    const on = left.filter((o) => o.attackingYou).length;
    const danger = on > 0 && !vt.healsBySpell;
    if (!danger && t - this.combatIdle.since < NAV_IDLE_MS) return true;
    for (const m of missing) this.componentsOut.set(`none:${componentKey(m.name)}`, m.need);
    this.combatIdle.said = true;
    const text = `Combat: ${first.o.name} is within Monster Range, but ${vt.idleWhy(first.o.guid)}${danger ? '; no heal spell can be paid for either' : ''} (#${first.o.guid.toString(16)}, ${first.o.dist.toFixed(1)} m${first.o.attackingYou ? ', hitting you' : ''}${left.length > 1 ? `; ${left.length - 1} more with it` : ''})`;
    this.report(text, 'Warnings');
    this.note(`nothing to attack with: ${text}`);
    if (danger) this.api.componentsDanger(p.name, text, missing.map((m) => m.name), on);
    else this.api.routineEvent(`your routine "${p.name}" stands idle. ${text}`);
    return true;
  }

  /** The casts of one round of the running profile's buffs (SupplyWatch: fewer components than that is low); empty with buffing off or no run. */
  buffPass(): readonly SupplySpell[] {
    const p = this.profile;
    return p?.vtank && this.vt && p.modules.buffs && truthySetting(this.settings.EnableBuffing) ? this.vt.buffPass : [];
  }

  private navWatchAt = -Infinity;
  private navLastActing: string | null = null;

  /**
   * Navigation on, the run going, and the character no more than NAV_IDLE_M from one spot for NAV_IDLE_MS: say why once
   * per reason a run (a chat line when it is something to change; the nav_idle report always). Fighting, looting and
   * buffing in one place are the macro at work: reported, not said.
   */
  private watchNavIdle(p: RoutineProfile): void {
    // What the macro is doing, every tick (a step's label lasts only while it runs).
    if (this.acting) this.navLastActing = this.acting;
    const t = this.now();
    if (t - this.navWatchAt < STEP_MS) return;
    this.navWatchAt = t;
    // The settings and the run's state first: a paused run, or one with navigation off, reads nothing (the observation of
    // you rebuilt the pack's rows; PERF.routine-standby-upkeep).
    const me = this.paused || this.hand || !p.macro || !truthySetting(this.settings.EnableNav) || this.approachOnly(p) ? null : this.api.self();
    if (!me || me.dead) { this.navStill = null; return; }
    const s = this.navStill;
    if (!s || Math.hypot(me.pos.x - s.x, me.pos.y - s.y) > NAV_IDLE_M) { this.navStill = { x: me.pos.x, y: me.pos.y, since: t }; this.navLastActing = this.acting; return; }
    if (t - s.since < NAV_IDLE_MS) return;
    const why = this.navWhy ?? this.navBusyReason();
    // Where the route has it stand (a camped spot, beside the leader): no stall.
    if (why.reason === 'other' && t - this.navPostAt < NAV_IDLE_MS) return;
    if (this.navIdleSaid.has(why.reason)) return;
    this.navIdleSaid.add(why.reason);
    if (why.reason !== 'fighting' && why.reason !== 'looting' && why.reason !== 'buffing') {
      this.report(why.text, 'Warnings');
      // A finished route or a held walk is no fault; what follows needs a decision.
      if (why.reason === 'no_path' || why.reason === 'far' || why.reason === 'other') this.api.routineEvent(`your routine "${p.name}" is stuck: ${why.text}`);
    }
    this.note(`standing ${Math.round((t - s.since) / 1000)} s with navigation on: ${why.text}`);
    this.lifecycle({ type: 'nav_idle', reason: why.reason, indoors: me.indoors, points: this.nav?.route.points.length ?? 0 });
  }

  /** Nothing stops the route, yet the character stands: what the macro has been doing instead (its last action's label). */
  private navBusyReason(): { reason: NavIdleReason; short: string; text: string } {
    const a = this.navLastActing ?? '';
    if (/^(combat|approach)\b|attack/i.test(a)) return { reason: 'fighting', short: 'Nav: fighting', text: `fighting before walking on (${a})` };
    if (/loot|corpse|salvage/i.test(a)) return { reason: 'looting', short: 'Nav: looting', text: `looting before walking on (${a})` };
    if (/^(buff|force buff|helper|recharge|dispel|pet|mana|buff item)\b/i.test(a)) return { reason: 'buffing', short: 'Nav: buffing', text: `buffing before walking on (${a})` };
    const n = this.nav;
    return { reason: 'other', short: 'Nav: not moving', text: `Navigation is on but the character hasn't moved for ${NAV_IDLE_MS / 1000} s${n ? ` (route "${n.route.name}", next point ${n.i + 1}${a ? `; last: ${a}` : ''})` : ''}` };
  }

  /** One point of the loaded route; circular loops, linear turns back, once ends (route-done). */
  private async walkNav(): Promise<void> {
    const n = this.nav!;
    this.acting = `route "${n.route.name}"`;
    this.busy = true;
    if (n.route.mode === 'follow') {
      // VirindiTank's Follow route: keep within Follow/Nav Min of the leader; it never finishes. With
      // FollowAroundCorners (on by default) it runs the leader's own path, corner by corner; off, straight at them.
      try {
        const within = Math.max(0.5, Number(this.settings.NavCloseStopRange) || 2);
        const p = this.profile;
        if (p) this.watchLeader(p, true);
        const f = this.follow;
        const obs = this.api.look({ radius: FOLLOW_SIGHT_M, max: 100 });
        const lead = f?.inSight ? findLeader(obs.nearby, f.who) : undefined;
        // Out of sight in another room of this dungeon, placed a moment ago: to where they were last placed, by the doorway
        // route (walkTo of an unseen fellow goes there: AgentApi.walkToLastSeen); they are followed on once in sight.
        // Through the portal they took (watchLeader found it): the use walks there and steps in; on the far side they are
        // followed on as ever (in sight, or by their last placement there).
        if (f && !lead && obs.me && f.portal) {
          f.walking = 'portal';
          const pg = f.portal;
          const r = await this.api.use(pg.guid, { why: `following ${f.who} (your routine's Follow)` });
          this.note(`Follow: through ${pg.name} #${pg.guid.toString(16)} after ${f.who}: ${r.message.split('\n')[0]}`);
          if (r.ok) this.followMoved(`went through ${pg.name} after ${f.who}`);
          if (!r.ok) { this.followPortalFailed.set(pg.guid, this.now()); this.report(`Follow: couldn't follow ${f.who} through ${pg.name}: ${r.message.split('\n')[0]}`, 'Warnings'); }
          f.portal = null;
          return;
        }
        if (f && !lead && obs.me && f.lastSeen) {
          // No way on foot to where they were placed (another part of the dungeon, joined only by a portal or a one-way
          // drop the other way): said once, and not walked at again for FOLLOW_NO_WAY_MS. Arcanist's Follow walked at
          // Bulwark's re-entry spot 36 times in 20 s, each ending at once "no way on foot" (2026-10-18 14:52:14–34Z).
          if (f.noWayUntil && this.now() < f.noWayUntil) { await sleep(1000); return; }
          f.walking = 'last-seen';
          const r = await this.api.walkTo(f.who, { within: 2, timeoutMs: 15_000 });
          this.noteFollowDrop(r.message, f.who);
          if (!r.ok && /no way on foot|no doorway route|routeCutOff/i.test(r.message)) {
            f.noWayUntil = this.now() + FOLLOW_NO_WAY_MS;
            this.report(`Follow: no way on foot to where ${f.who} was last placed: ${r.message.split('\n')[0].replace(/^[^:]*: /, '')}; standing still (ask them where they are)`, 'Warnings');
          } else f.noWayUntil = 0;
          return;
        }
        // Out of the client's range on the landscape (watchLeader): to their last spot, then on the way they were going.
        if (f && !lead && obs.me && f.landscape?.goals.length) {
          f.walking = 'last-seen';
          const goal = f.landscape.goals[0];
          const r = await this.api.walkTo(mapCoordsText(goal), { within: 3, timeoutMs: 30_000 });
          if (this.follow === f && f.landscape?.goals[0] === goal) {
            if (r.ok || !/aggro|attack|hit/i.test(r.message)) f.landscape.goals.shift();
            if (!f.landscape.goals.length) this.note(`Follow: at the spot ${f.who} was heading for, and they are still out of your client's range`);
          }
          if (f.walking === 'last-seen') f.walking = null;
          return;
        }
        // Out of sight: stand still (watchLeader stopped us and said so) until they come back.
        if (!f || !lead || !obs.me) { await sleep(1000); return; }
        const me = obs.me.pos;
        // Within reach on your storey: a leader a storey down (Bulwark on Mountain Keep's −6 deck, 5 m across and 6 m
        // under her) is not reached by standing over them.
        const otherStorey = obs.me.indoors && Math.abs(lead.dz) >= AgentApi.OTHER_FLOOR_M;
        if (lead.dist <= within && !otherStorey) { this.navPostAt = this.now(); f.trail = [leaderAt(me, lead)]; await sleep(500); return; }
        // NavFarStopRange: a leader this far off isn't followed (VTank holds until they are nearer).
        const far = Number(this.settings.NavFarStopRange);
        if (Number.isFinite(far) && far > 0 && lead.dist > far) { await sleep(1000); return; }
        // A corner reached, or just passed (a few metres off and nearer the next corner than it is): on to the next one.
        const d = (u: { x: number; y: number }, v: { x: number; y: number }): number => Math.hypot(u.x - v.x, u.y - v.y);
        while (f.trail.length > 1 && (d(f.trail[0], me) <= FOLLOW_CORNER_M || (d(f.trail[0], me) <= 3 && d(me, f.trail[1]) < d(f.trail[0], f.trail[1])))) f.trail.shift();
        // Indoors the leader is walked to by the doorway route (walkTo plans rooms, storeys, drops and ramps); the trail's
        // corners are flat points with no storey, so in Mountain Keep a corner past the leader's drop was "walked" on the
        // floor above (STREAM.routines-default, 2026-10-17).
        if (truthySetting(this.settings.FollowAroundCorners) && f.trail.length > 1 && !obs.me.indoors) {
          f.walking = 'corner';
          const corner = f.trail[0];
          await this.api.walkTo(mapCoordsText(corner), { within: FOLLOW_CORNER_M, timeoutMs: 15_000 });
          // Reached it, or couldn't: the next leg goes on to the next corner either way.
          if (this.follow === f && f.inSight && f.trail[0] === corner) f.trail.shift();
        } else {
          f.walking = 'lead';
          // At a run, always: no walking pace near them (Shift-walking had the pair walking most of the time on stream,
          // 2026-10-14); within Follow/Nav Min of them it stands until they move off.
          // A storey away, near them (walkTo's `within` is the straight line, so 8 m was "arrived" 6 m above them).
          // The same no-way-on-foot backoff as the last-placement walk: a leader in sight on a part of the dungeon no walk
          // reaches is not walked at every cycle.
          if (f.noWayUntil && this.now() < f.noWayUntil) { await sleep(1000); return; }
          // Tracked: indoors the way is planned again as they go on into other rooms (WalkOptions.track), not run straight
          // at where they are now from the plan made at the start (Sand Shallow, 2026-10-19: a floor up, 20–30 m behind).
          const r = await this.api.walkTo(lead.guid, { within: otherStorey ? Math.min(within, STOREY_FOLLOW_M) : within, timeoutMs: 15_000, track: true });
          this.noteFollowDrop(r.message, f.who);
          if (!r.ok && /no way on foot/i.test(r.message)) {
            f.noWayUntil = this.now() + FOLLOW_NO_WAY_MS;
            this.report(`Follow: no way on foot to ${f.who}: ${r.message.split('\n')[0].replace(/^[^:]*: /, '')}; standing still (ask them to come to you)`, 'Warnings');
          } else f.noWayUntil = 0;
        }
      } finally { if (this.follow) this.follow.walking = null; this.busy = false; this.acting = null; }
      return;
    }
    try {
      // Follow/Nav Min (NavCloseStopRange): how near a waypoint counts as reaching it.
      const within = Math.max(0.5, Number(this.settings.NavCloseStopRange) || 2);
      const route = n.route, at = n.i;
      const v = await this.visitPoint(route, at, within);
      // Held (a checkpoint not yet confirmed, a point past NavFarStopRange), or the route changed meanwhile.
      if (!v.advance || this.nav !== n || n.route !== route) return;
      const last = n.route.points.length - 1;
      if (n.route.mode === 'once') { if (n.i >= last) n.done = true; else n.i++; }
      else if (n.route.mode === 'circular') n.i = n.i >= last ? 0 : n.i + 1;
      else { if (n.i + n.dir > last || n.i + n.dir < 0) n.dir = (-n.dir) as 1 | -1; n.i = Math.max(0, Math.min(last, n.i + n.dir)); }
    } finally {
      this.busy = false;
      this.acting = null;
    }
  }

  /** The rule (state#index) whose actions run now: attack-nearest's wait gives way to a rule above it. */
  private runningKey: string | null = null;

  /** A rule above `key` (state#index) in the current state that would fire now, by label; null if none (or the state moved on). */
  private ruleAbove(key: string): string | null {
    const [state, idx] = [key.slice(0, key.lastIndexOf('#')), Number(key.slice(key.lastIndexOf('#') + 1))];
    if (state !== this.state || !Number.isFinite(idx)) return null;
    const v = this.dryRun();
    const at = v.findIndex((x) => x.fires);
    return at >= 0 && at < idx ? v[at].rule : null;
  }

  private async run(actions: RoutineAction[], p: RoutineProfile, key?: string): Promise<void> {
    const gen = this.gen;
    this.runningKey = key ?? null;
    let idle = true;
    for (const a of actions) {
      if (this.stopRequested || this.profile !== p || this.gen !== gen) return;
      const r = await this.act(a, p);
      if (r) this.note(`${a.kind}: ${r.message.split('\n')[0]}`);
      if (!r?.idle) idle = false;
      if (a.kind === 'set-state' || a.kind === 'stop') return;
    }
    // Every action found nothing to do (a met training plan, no corpse of ours, buffs all up):
    // firing it again at once would starve the rules below it.
    if (idle && key) { this.resting.set(key, this.now() + IDLE_REST_MS); this.note(`resting "${this.acting ?? key}" ${IDLE_REST_MS / 1000} s (nothing to do)`); }
  }

  /**
   * Loot one corpse or chest with the profile's loot rules: the macro walks to it first, each item goes
   * through the rules, and the corpse book learns how it went. The macro's looting and VirindiTank's
   * "Loot this Container" hotkey (lootThis) both come here.
   */
  private async lootOne(corpse: { guid: number; dist: number; dz?: number; name?: string }, p: RoutineProfile): Promise<AgentResult> {
    // The kill it is of, whichever way it came to be looted: done with once the corpse is.
    if (corpse.name) this.matchCorpses([{ guid: corpse.guid, name: corpse.name }]);
    const kill = this.kills.find((k) => k.corpse === corpse.guid);
    const st = this.settings;
    const bs = this.loot.settings(st);
    const book = this.loot.book;
    const now = () => this.now();
    // The macro walks to within CorpseApproachRange-Min first, then opens it (MOSS CorpseApproach).
    if (p.macro) {
      const min = Math.max(0.5, Number(st['CorpseApproachRange-Min']) || 0);
      if (straightDist(corpse) > min) await this.api.walkTo(corpse.guid, { within: min, timeoutMs: 30_000 });
    }
    // Each item goes through the loot rules, first match wins. A rule on value, burden or appraisal
    // text examines the item first (an Appraise, as a player would); name- and type-only rules don't.
    // No rule, or ignore: an unknown scroll you can learn, or a mana stone / donor (lootExtras.ts), else
    // left on the corpse. Salvage is taken (to salvage later), as VTank does.
    const examined = new Map<number, (ReturnType<typeof appraisalFacts> & { props?: ItemProps; at?: number }) | 'pending'>();
    const askedAt = new Map<number, number>();
    const me = this.lootCharacter();
    const paletteWaits = new Map<number, number>();
    const needsColours = p.loot.some((r) => !r.disabled && r.match.colours?.length);
    const consumables = p.vtank?.consumables ?? [];
    // CorpseItemIDTimeoutSeconds: how long an item's examination is waited for (asked again while it lasts).
    const idTimeout = Math.max(1, Number(st.CorpseItemIDTimeoutSeconds) || 60) * 1000;
    this.loot.beginPass();
    // What an item's decision leaves to do once it is in the pack. Counted and said there, not at the decision: a refused
    // pick decided again each try ran "kept" up by 15 a minute with nothing taken (BUG.macro-loot-refused-retry-stall).
    const onArrival = new Map<number, (name: string) => void>();
    const extras = new Map<number, ReturnType<LootExtras['itemAction']>>();
    const arrivals = {
      onTaken: (x: { guid: number; name: string }) => { this.stats.kept++; onArrival.get(x.guid)?.(x.name); },
      onRefused: (x: { guid: number; name: string }, why: string) => {
        this.note(`loot: ${x.name} not taken: ${why}`);
        this.report(`Could not take ${x.name}: ${why}`, 'Warnings');
      },
    };
    // A rule that leaves the item (none, or Leave) still lets the scroll and mana checks have it (MOSS Looting: NoLoot falls through).
    const takes = (r: LootRule | null): boolean => !!r && r.action !== 'ignore';
    const decide = (it: { guid: number; name: string; itemType: number; objectDescFlags: number; palettes: ItemPalette[]; uiEffects?: number }): LootDecision => {
      const item = { name: it.name, type: itemTypeLabel(it.itemType), descFlags: it.objectDescFlags, palettes: it.palettes };
      const view = { guid: it.guid, name: it.name, itemType: it.itemType, descFlags: it.objectDescFlags, ...(it.uiEffects !== undefined ? { uiEffects: it.uiEffects } : {}) };
      // Colour rules need the item's palettes loaded (streamed builds fetch them on demand); wait up to ~5 s.
      if (needsColours && it.palettes.some((x) => x.example === null) && (paletteWaits.get(it.guid) ?? 0) < 10) {
        paletteWaits.set(it.guid, (paletteWaits.get(it.guid) ?? 0) + 1);
        return 'wait';
      }
      let facts = examined.get(it.guid);
      if (facts === undefined && (needsExamination(p.loot, item) || (!takes(lootRuleFor(p.loot, item, me)) && this.loot.needsLook(view, consumables, st)))) {
        examined.set(it.guid, 'pending');
        if (!askedAt.has(it.guid)) askedAt.set(it.guid, this.now());
        void this.api.appraise(it.guid, { quiet: true }).then((r) => {
          if (r.ok) examined.set(it.guid, { ...appraisalFacts(r.message), ...(r.data ? { props: r.data as ItemProps } : {}) });
          // No answer: asked again until the ID timeout runs out, then decided without it.
          else if (this.now() - (askedAt.get(it.guid) ?? 0) < idTimeout) examined.delete(it.guid);
          else examined.set(it.guid, { appraisal: '' });
        });
        return 'wait';
      }
      if (facts === 'pending') return 'wait';
      const rule = lootRuleFor(p.loot, { ...item, ...(facts ?? {}) }, me);
      if (!rule || rule.action === 'ignore') {
        // Asked once per item: a scroll already marked to read would not be taken a second time.
        const extra = extras.has(it.guid) ? extras.get(it.guid)! : this.loot.itemAction(view, (facts as { props?: ItemProps } | undefined)?.props, consumables, st);
        extras.set(it.guid, extra);
        if (!extra) { this.stats.left++; return 'skip'; }
        onArrival.set(it.guid, (name) => this.report(`${extra === 'read' ? 'Took to read' : extra === 'stone' ? 'Kept' : 'Took for its mana'} ${name} (${extra === 'read' ? 'an unknown scroll' : extra === 'stone' ? 'a mana stone' : 'a mana donor'})`));
        return 'take';
      }
      if (rule.action === 'keep-up-to') {
        const held = this.api.inventory().filter((i) => lootRuleFor([rule], { name: i.name, type: i.type, value: i.value, burden: i.burden }))
          .reduce((t, i) => t + (i.stack ?? 1), 0);
        if (held >= (rule.count ?? 1)) { this.stats.left++; return 'skip'; }
      }
      onArrival.set(it.guid, (name) => {
        this.report(`${rule.action === 'sell' ? 'Took to sell' : rule.action === 'salvage' ? 'Took to salvage' : rule.action === 'read' ? 'Took to read' : 'Kept'} ${name} (rule: ${rule.label ?? rule.action})`);
        // VTank salvages what a Salvage rule took once no corpse is open (salvageUpkeep); a Read rule's scroll is read later.
        if (rule.action === 'salvage') this.toSalvage.set(it.guid, { name, tries: 0 });
        if (rule.action === 'read') this.loot.readTaken(view, (facts as { props?: ItemProps } | undefined)?.props);
      });
      return 'take';
    };
    // VTank's corpse timings (CorpseOpenTimeoutSeconds, CorpseItemAppearanceTimeoutSeconds, CorpseLootItemMaxAttempts)
    // for the macro; a rule's loot keeps the agent's own. Either way the corpse is closed when done.
    const opts = p.macro ? {
      openTimeoutMs: Math.max(250, (Number(st.CorpseOpenTimeoutSeconds) || 1.5) * 1000),
      appearMs: Math.min(300, Math.max(0, Number(st.CorpseItemAppearanceTimeoutSeconds) || 0)) * 1000,
      itemTries: Math.min(100, Math.max(1, Math.round(Number(st.CorpseLootItemMaxAttempts) || 20))),
      close: true, ...arrivals,
    } : { close: true, ...arrivals };
    const since = this.api.currentSeq();
    // The status names the loot, not just "macro", while it runs.
    const was = this.acting;
    if (was === 'macro' && corpse.name) this.acting = `loot ${corpse.name}`;
    const r = await this.api.loot(corpse.guid, null, decide, opts);
    if (was === 'macro' && this.acting === `loot ${corpse.name}`) this.acting = was;
    // Refused by the server: "in use" skips it 10 s; a loot-rights refusal sets it aside until the server could open
    // it to you (corpseBook.ts denied). Before, every refusal skipped 10 s, so another player's corpse was asked for
    // again and again (17 refusals in 5 min, trace d98e7a4e082e5f81, 2026-11-25; BUG.macro-loot-rights-loop).
    const refusalSince = () => this.api.eventsSince(since).map((e) => (e.type === 'chat' && !/^\((say|tell|emote|channel)\) /.test(e.text) ? e.text.replace(/^\([a-z]+\) /, '') : ''))
      .find((t) => t && isCorpseDenial(t));
    let refusal = refusalSince();
    // An open that timed out may still be refused: the server answers once its walk to the corpse ends, which can be
    // after VTank's short CorpseOpenTimeoutSeconds. Its refusal is waited for a moment, else it was lost (the next
    // pass starts a new mark) and the corpse counted only an unanswered open, tried again at once.
    if (refusal === undefined && !r.ok && /never opened/.test(r.message)) {
      await this.api.waitFor({ types: ['chat'], sinceSeq: since, chatMatch: CORPSE_DENIAL_WAIT }, LATE_REFUSAL_WAIT_MS);
      refusal = refusalSince();
    }
    if (refusal !== undefined) {
      const until = book.denied(corpse.guid, now(), bs, refusal);
      const wait = until === null ? 'not trying it again' : `skipping it for ${Math.max(1, Math.round((until - now()) / 1000))} s`;
      return { ...r, message: `${r.message}; refused, ${wait}` };
    }
    // Never opened: an attempt; after BlacklistCorpseOpenAttemptCount it is skipped for BlacklistCorpseOpenTimeoutSeconds.
    if (!r.ok && /never opened/.test(r.message)) {
      if (book.openFailed(corpse.guid, now(), bs)) {
        if (kill) kill.looted = true;
        return { ...r, message: `${r.message}; skipping it for ${bs.blacklistSeconds} s` };
      }
      return r;
    }
    book.complete(corpse.guid, now());
    if (kill) kill.looted = true;
    return r;
  }

  /** Whether a monster stands within the held position's range (always, with none held). */
  private holdOk(o: { dist: number; bearing: number }): boolean {
    const me = this.api.self();
    return !this.hold || !me || holdAllows(this.hold, me.pos, o);
  }

  /**
   * pull (beyond VTank, Jake 2026-10-12): one attack order on the nearest match, broken off as soon as a swing or shot
   * lands on it (a chat line naming it) or it turns on you, then a run back to the fallback point that keeps going while
   * hit. A plain attack, as the attack button sends: the server walks a melee character in and a missile one shoots; a
   * caster casts the macro's attack spell (AgentApi.attack), and the bolt's damage line is its landing.
   */
  private async pull(a: Extract<RoutineAction, { kind: 'pull' }>): Promise<AgentResult> {
    let re: RegExp;
    try { re = new RegExp(a.pattern, 'i'); } catch { return { ok: false, message: `bad pattern /${a.pattern}/` }; }
    const m = this.api.look({ radius: a.meters ?? 60, max: 60 }).nearby.filter((o) => o.kind === 'monster' && !o.dying && re.test(o.name) && inMonsterRange(o, a.meters ?? 60)).sort((x, y) => straightDist(x) - straightDist(y))[0];
    if (!m) return { ok: false, message: `nothing matching /${a.pattern}/ within ${a.meters ?? 60} m`, idle: true };
    const since = this.api.currentSeq();
    const r = this.api.attack(m.guid, { far: true, ...this.leashStayNear() }); // a routine's targets are its rules' (no floor refusal)
    if (!r.ok) return r;
    const t0 = this.now();
    let landed: string | null = null;
    while (this.now() - t0 < PULL_LAND_MS && !this.stopRequested) {
      landed = pullLanded(m, this.api.eventsSince(since), this.api.attackersOfMe());
      if (landed) break;
      await this.api.waitFor({ types: ['chat', 'attacked', 'target-died', 'target-lost', 'death'] as never }, 500);
    }
    this.api.stopAttacking();
    if (!landed) return { ok: false, message: `${m.name}: no swing or shot landed in ${PULL_LAND_MS / 1000} s; not pulled` };
    const back = await this.api.walkTo(a.back, { within: 2, timeoutMs: 120_000, flee: true });
    if (a.holdMeters) { const at = parseMapCoords(a.back); if (at) this.hold = { x: at.x, y: at.y, meters: a.holdMeters }; }
    return { ok: back.ok, message: `pulled ${m.name} (${landed}); back to ${a.back}: ${back.message.split('\n')[0]}` };
  }

  /**
   * recall (beyond VTank, Jake 2026-10-12): a recall command or spell that gives up when abortAttackers or more creatures
   * are on you before it takes you. Retail breaks the kneel with a jump (CMotionInterp::LeaveGround →
   * RemoveLinkAnimations); ACE cancels a recall when you end it more than 8 m from where it began
   * (Player_Location.RecallMoveThreshold), so the jump is followed by a run that far from the attackers.
   */
  private async recall(a: Extract<RoutineAction, { kind: 'recall' }>): Promise<AgentResult> {
    const limit = a.abortAttackers ?? 1;
    const count = () => this.api.attackersOfMe().size;
    if (count() >= limit) return { ok: false, message: `not recalling: ${count()} creature(s) attacking you` };
    const mark = this.api.currentSeq();
    const command = a.via.trim().startsWith('/');
    this.api.stopMoving();
    // A spell's cast resolves when it lands or fails; a failure (fizzle, no such spell) is the recall's answer.
    const cast: { r: AgentResult | null } = { r: null };
    if (command) { const r = this.api.say(a.via.trim()); if (!r.ok) return r; } else void this.api.cast(/^\d+$/.test(a.via.trim()) ? Number(a.via) : a.via.trim(), 'self').then((r) => { cast.r = r; });
    const t0 = this.now();
    const entered = () => this.api.status().screen === 'portal-space' || this.api.eventsSince(mark).some((e) => e.type === 'portal' && /entered/.test(e.text));
    while (this.now() - t0 < RECALL_WAIT_MS && !this.stopRequested) {
      if (entered()) {
        await this.api.waitFor({ types: ['portal'] as never }, 30_000);
        return { ok: true, message: `recalled (${a.via})` };
      }
      const n = count();
      if (n >= limit) {
        // The client's own abort: a jump cuts the kneel; then far enough that the server cancels it too.
        this.api.jump();
        const seen = this.api.look({ radius: 80, max: 60 }).nearby;
        const away = awayWord([...this.api.attackersOfMe().keys()].map((g) => seen.find((o) => o.guid === g)).filter((o): o is NonNullable<typeof o> => !!o));
        await sleep(400);
        const run = away ? await this.api.walkTo(`${RECALL_MOVE_M}m ${away}`, { within: 1, timeoutMs: 15_000, flee: true }) : null;
        return { ok: false, message: `recall aborted: ${n} creature(s) attacking you${run ? `; ran ${away}: ${run.message.split('\n')[0]}` : ''}` };
      }
      if (cast.r && !cast.r.ok && !entered()) return cast.r;
      await this.api.waitFor({ types: ['portal', 'attacked', 'attackers-up'] as never }, 250);
    }
    return { ok: false, message: `${a.via}: no portal space in ${RECALL_WAIT_MS / 1000} s` };
  }

  private async act(a: RoutineAction, p: RoutineProfile): Promise<AgentResult | null> {
    switch (a.kind) {
      case 'set-state':
        this.enterState(a.state, this.acting);
        return { ok: true, message: `→ "${a.state}"` };
      case 'stop': this.stop('stopped by its own rule', 'rule'); return null;
      // A spell by name, or by id (imported VTank recall steps carry the id).
      case 'cast': return this.api.cast(/^\d+$/.test(a.spell.trim()) ? Number(a.spell) : a.spell, a.target === 'target' ? null : 'self');
      case 'cast-buffs': {
        const set = p.buffSets.find((b) => b.name === a.set);
        if (!set) return { ok: false, message: `no buff set "${a.set}"` };
        const active = this.facts.activeSpells();
        const due = set.spells.filter((s) => {
          const on = active.find((x) => x.name.toLowerCase() === s.spell.toLowerCase());
          return !on || on.remaining < (set.rebuffBelowSeconds ?? 60);
        });
        let cast = 0;
        for (const s of due) {
          if (this.hazardDue()) return { ok: true, message: `cast ${cast} of ${due.length}: the floor hurts here` };
          const r = await this.api.cast(s.spell, s.target && s.target !== 'self' ? s.target : 'self');
          if (!r.ok) {
            if (cast) this.report(`Rebuffed ${cast} of ${due.length} spells (set: ${set.name}); ${r.message}`);
            // One that keeps being refused rests the set a minute (as a VirindiTank buff's three misses do), so it can't hold
            // the route or the rules below for good.
            const m = this.buffSetMisses;
            const rest = ++m.n >= BUFF_SET_TRIES;
            if (rest) { m.n = 0; m.until = this.now() + BUFF_SET_REST_MS; }
            return { ...r, ...(rest ? { idle: true } : {}) };
          }
          this.buffSetMisses.n = 0;
          cast++;
          await sleep(3500); // a cast's wind-up and recovery
        }
        if (cast) { this.stats.rebuffs++; this.report(`Rebuffed ${cast} of ${due.length} spells (set: ${set.name})`); }
        return { ok: true, message: due.length ? `cast ${due.map((d) => d.spell).join(', ')}` : 'buffs all up', ...(due.length ? {} : { idle: true }) };
      }
      // A swing under way is broken off first, and a potion or food on you is a plain use (AgentApi.useCarried): a rule's
      // "use Stamina Elixir on self" mid-fight got "You cannot move or use an item while attacking" and "Cannot use the
      // Stamina Elixir with the Claude Bulwark" (2026-10-18).
      case 'use-item': {
        const to = a.to ?? (a.on === 'target' ? this.api.targetName() : 'self');
        if (to === null || to === undefined || to === '') return { ok: false, message: `no target to use ${a.item} on` };
        return this.api.useCarried(a.item, to);
      }
      case 'attack-nearest': {
        const obs = this.api.look({ radius: a.meters ?? 60, max: 30 });
        // A VirindiTank Monsters row with priority -1 means leave that one alone, whoever asks.
        const ignored = (o: { guid: number; name: string; dist: number; dz?: number; relBearing: number }) => !!p.vtank && matchMonsterRow(p.vtank.monsters, o, { settings: this.settings }).priority < 0;
        // SkipUnreachableMonsters, as the macro: hand to hand, not one only the long way round, a storey off or away from your
        // fellow reaches (AgentApi.meleeChaseBar; the stream's 2026-10-18 03:16Z chases up Mountain Keep's floors).
        const skipFar = beyondSetting(this.settings, 'SkipUnreachableMonsters');
        const fit = obs.nearby.filter((o) => o.kind === 'monster' && !o.dying && !ignored(o) && this.holdOk(o) && this.switchOk(o) && (!a.names?.length || a.names.some((n) => o.name.toLowerCase().includes(n.toLowerCase()))) && !(skipFar && this.api.meleeChaseBar(o.guid)) && (o.guid === this.handPick || !this.api.hazardBar(o.guid)) && inMonsterRange(o, a.meters ?? 60)).sort((x, y) => straightDist(x) - straightDist(y));
        // One your last bolts did nothing to only when there is no other (the cast at it steps aside first: AgentApi.castAttack).
        for (const [g, b] of this.attackBarred) if (b.until <= this.now()) this.attackBarred.delete(g);
        const open = fit.filter((o) => !this.attackBarred.has(o.guid));
        const m = open.find((o) => !this.api.boltRefused(o.guid)) ?? open[0] ?? fit[0];
        // Nothing to fight is nothing to do: the rule rests, so the rules below it (a "clear" / move-on rule) get their turn
        // (2026-10-13: a monster-within rule saw a creature the held position put out of reach, and fired twice a second).
        if (!m) return { ok: false, message: this.hold ? `no monster in reach within ${this.hold.meters} m of the held position` : 'no monster in reach', idle: true };
        const since = this.api.currentSeq();
        const r = this.api.attack(m.guid, p.macro ? { height: vtAttackHeight(this.settings), power: this.macroAttackPower(p, m), far: true, ...this.leashStayNear(), ...this.roams() } : { far: true, ...this.leashStayNear(), ...this.roams() });
        if (!r.ok) {
          // Refused (another floor, not attackable): the next one first, and in the macro no fight that holds up the loot.
          if (!r.targetGone) this.attackBarred.set(m.guid, { until: this.now() + VtMacro.REFUSED_ASIDE_MS, why: r.message.split('\n')[0] });
          return r;
        }
        if (!this.hold) {
          // Watched in half-second slices: a rule above this one that fires now (a "Low health" heal, a "Pack full"),
          // or the player taking over, ends the wait and the next step runs it; the server keeps swinging meanwhile.
          // Before 2026-10-17 the whole fight (up to 2 minutes) went by with no rule checked, so a heal rule above the
          // fight rule fired only between kills.
          const t0 = this.now();
          const mine = this.runningKey;
          // The end is read off the events since the order (a slice's wait may start after it came).
          const over = (): boolean => this.api.eventsSince(since).some((e) => e.type === 'death' || ((e.type === 'target-died' || e.type === 'target-lost') && e.guid === m.guid));
          while (this.now() - t0 < 120_000 && !over()) {
            await this.api.waitFor({ types: ['target-died', 'target-lost', 'death'] as never }, 500);
            if (over() || this.stopRequested) break;
            if (this.isHeld()) { this.gen++; return { ok: true, message: `left ${m.name} to you (you took over)` }; }
            if (this.hazardDue()) { this.gen++; return { ok: true, message: `broke off ${m.name}: the floor hurts here` }; }
            const above = mine ? this.ruleAbove(mine) : null;
            if (above) { this.gen++; return { ok: true, message: `broke off ${m.name} for "${above}"` }; }
          }
        } else {
          // Holding position: the fight is watched, and broken off once the target goes past the anchor's range (no chase down a ledge).
          const t0 = this.now();
          while (this.now() - t0 < 120_000) {
            const ev = await this.api.waitFor({ types: ['target-died', 'target-lost', 'death'] as never }, 500);
            if (ev.length) break;
            if (this.hazardDue()) { this.gen++; return { ok: true, message: `broke off ${m.name}: the floor hurts here` }; }
            // The target wherever the client knows it: a held range reaches 500 m, past a 120 m look.
            const o = this.api.nearby(Infinity).find((x) => x.guid === m.guid);
            if (o && !o.dying && this.hold && !this.holdOk(o)) {
              this.api.stopAttacking();
              return { ok: false, message: `${m.name} went past the held position's ${this.hold.meters} m: left it` };
            }
          }
        }
        const end = this.api.eventsSince(since).find((e) => (e.type === 'target-died' || e.type === 'target-lost' || e.type === 'death') && (e.type === 'death' || e.guid === m.guid));
        if (end?.type === 'target-died') this.foughtDied(m.name, m.guid, end.t);
        return { ok: end?.type === 'target-died', message: end?.type === 'target-died' ? `killed ${m.name}` : end?.type === 'target-lost' ? `${m.name} got away` : end?.type === 'death' ? 'you died' : `fight with ${m.name} went on too long` };
      }
      case 'loot-nearby': {
        // Corpses of what this routine killed in the last two minutes (by the kill, and by the corpse's own
        // "Killed by …" once it is examined: never a stranger's kill of the same name), and with
        // LootFellowCorpses / LootAllCorpses the others VTank may take (corpseBook.ts). One corpse per step, each
        // once (a ring's or arc's kills each get theirs; the macro re-decides between corpses, as VTank's pass
        // does). VTank's pick (MOSS Looting.CorpseScan): within arm's reach (CORPSE_OPEN_RANGE_M) the least turn to
        // face it, else the nearest. The corpse appears a second or two after the death starts, so a fresh kill
        // waits up to 5 s for its own (matchCorpses: an older one of that name is not it), once.
        const st = this.settings;
        const bs = this.loot.settings(st);
        const book = this.loot.book;
        const now = () => this.now();
        const rareOnly = truthySetting(st.LootOnlyRareCorpses);
        const others = (bs.lootAll || bs.lootFellow) && !rareOnly;
        const meName = this.api.self()?.name ?? '';
        const reach = a.meters ?? 20;
        const corpses = () => this.api.look({ radius: reach, max: 30 }).nearby.filter((o) => o.kind === 'corpse' && straightDist(o) <= reach);
        let all = corpses();
        const pending = this.killsDue(all);
        if (!pending.length && !others && !this.ownDue(meName, reach)) return { ok: true, message: 'nothing of ours to loot', idle: true };
        // One lying in an acid pool stays there: said, and its kill counts as done.
        const sunk = (c: { guid: number }): string | null => this.api.hazardAtObject(c.guid);
        const asked = new Set<number>();
        let lootable: typeof all = [];
        for (let w = 0; ; w++) {
          book.observe(all.map((c) => c.guid), now(), bs);
          this.matchCorpses(all);
          for (const c of all) {
            const what = sunk(c), k = what ? this.kills.find((x) => x.corpse === c.guid && !x.looted) : undefined;
            if (k) { k.looted = true; this.report(`Left ${c.name}: it lies in ${what}, which hurts whoever goes in`, 'Warnings'); }
          }
          const wanted = this.killsToLoot();
          const isKills = (g: number): boolean => wanted.some((k) => k.corpse === g);
          // The ones to try now: a kill's, the others with those options, one of a kill's name still to be looked at, and
          // your own kill by its description whatever the options (set aside a while, "in use", it is still yours to loot
          // after). For a rare, only the kills around its announcement.
          const cands = all.filter((c) => !book.skipped(c.guid, now(), bs) && !sunk(c)
            && (isKills(c.guid) || (!rareOnly && (others || book.isOwn(c.guid, meName) || wanted.some((k) => isCorpseOf(c.name, k.name))))));
          // Each one not yet described is examined (one look this pass; VTank asks every corpse as it appears).
          for (const c of cands) if (book.needsDescription(c.guid) && !asked.has(c.guid)) { asked.add(c.guid); await this.loot.describe(c.guid, st); }
          this.matchCorpses(all);
          const ctx = { me: meName, fellows: this.loot.fellows(), settings: bs, now: now() };
          // Described: VTank's CanLoot. Not described (no answer): your own kill's, as matched.
          lootable = cands.filter((c) => { const may = book.mayLoot(c.guid, ctx); return may === true || (may === undefined && isKills(c.guid)); });
          if (rareOnly && lootable.some((c) => book.isRare(c.guid))) lootable = lootable.filter((c) => book.isRare(c.guid));
          // Waited for only while a fresh kill's own corpse isn't there at all (one set aside is there: no wait for it).
          if (lootable.length || w >= 10 || !pending.some((k) => !k.looted && !k.looked && k.corpse === undefined)) break;
          await sleep(500);
          all = corpses();
        }
        const corpse = pickCorpse(lootable);
        if (corpse) return this.lootOne(corpse, p);
        if (pending.length && pending.every((k) => k.looted)) return { ok: true, message: 'left the corpse: it lies where the floor hurts', idle: true };
        // None of ours turned up: those kills are not waited for again (one wait per kill, not two minutes of looks).
        for (const k of pending) if (k.corpse === undefined) k.looked = true;
        return { ok: true, message: pending.length ? `no corpse of ours within ${Math.round(reach)} m${a.meters !== undefined && p.macro ? ' (VTank walks to corpses only as far as CorpseApproachRange-Max, the Approach box; 0 never walks)' : ''}` : 'no corpse to loot yet', idle: true };
      }
      case 'follow-route': {
        const route = p.routes.find((r) => r.name === a.route);
        if (!route) return { ok: false, message: `no route "${a.route}"` };
        if (route.mode === 'follow') return { ok: false, message: route.follow ? `route "${route.name}" follows ${route.follow}, not points: load it (load-route, or the profile's navRoute)` : `route "${route.name}" follows nobody: its "follow" field (the player's name) is not set` };
        if (!route.points.length) return { ok: false, message: `route "${route.name}" has no points` };
        const pos = this.routeIndex.get(route.name) ?? { i: 0, dir: 1 as const };
        const v = await this.visitPoint(route, pos.i, 3);
        const r: AgentResult = { ok: v.ok, message: `point ${pos.i + 1}: ${v.message}` };
        if (!v.advance) return r;
        let next = pos.i + pos.dir;
        let dir = pos.dir;
        if (next >= route.points.length) { if (route.mode === 'circular') next = 0; else if (route.mode === 'linear') { dir = -1; next = Math.max(0, route.points.length - 2); } else next = route.points.length - 1; }
        if (next < 0) { dir = 1; next = Math.min(1, route.points.length - 1); }
        this.routeIndex.set(route.name, { i: next, dir });
        return r;
      }
      case 'walk-to': return this.api.walkTo(a.coords, { within: 3, timeoutMs: 120_000 });
      // Beyond VTank, Jake 2026-10-12 (beyondVtank.ts; docs/automation-vtank-window.md).
      case 'flee-to': {
        // Through a portal too (acjs-1b, 2026-10-12): AgentApi.use with flee keeps walking to it through hits.
        if (a.coords) {
          const r = await this.api.walkTo(a.coords, { within: 3, timeoutMs: 120_000, flee: true });
          if (!r.ok || !a.portal) return r;
        }
        return a.portal ? this.api.use(a.portal, { flee: true }) : { ok: false, message: 'flee-to needs coords or a portal' };
      }
      case 'hold-position': {
        const me = this.api.self();
        const at = a.coords ? parseMapCoords(a.coords) : me ? { x: me.pos.x, y: me.pos.y } : null;
        if (!at) return { ok: false, message: a.coords ? `can't read ${a.coords}` : 'your position is not known yet' };
        this.hold = { x: at.x, y: at.y, meters: a.meters };
        return { ok: true, message: `holding position: nothing fought more than ${a.meters} m from ${a.coords ?? 'here'}` };
      }
      case 'release-position': this.hold = null; return { ok: true, message: 'position released' };
      case 'pull': return this.pull(a);
      case 'loot-corpse': {
        // The nearest by that name the corpse book hasn't set aside (looted, refused: a rule that keeps firing must not
        // ask the server for a corpse it just refused, every few seconds).
        const want = a.name.trim().toLowerCase();
        const named = this.api.look({ radius: a.meters ?? 40, max: 60 }).nearby.filter((o) => o.kind === 'corpse' && o.name.toLowerCase() === want && straightDist(o) <= (a.meters ?? 40)).sort((x, y) => straightDist(x) - straightDist(y));
        const bs = this.loot.settings(this.settings);
        const c = named.find((o) => !this.loot.book.skipped(o.guid, this.now(), bs));
        if (!c) return { ok: true, message: named.length ? `${a.name}: set aside (looted, or the server refused it a moment ago)` : `no ${a.name} within ${a.meters ?? 40} m`, idle: true };
        return this.lootOne(c, p);
      }
      case 'recall': return this.recall(a);
      case 'use-object': return this.api.use(a.name);
      // Route steps (a rule running one has no point): the portal by id or nearest you; a checkpoint where you stand.
      case 'use-portal': return runUseStep(this.nodeCtx(p), a, { point: null, usePortalDistance: Number(this.settings.UsePortalDistance) || 4 });
      case 'checkpoint': { const me = this.api.self(); return me ? runCheckpoint(this.nodeCtx(p), mapCoordsText(me.pos), Math.max(0.5, Number(this.settings.NavCloseStopRange) || 2)) : { ok: false, message: 'your position is not known yet' }; }
      case 'create-view': {
        const v = parseMetaView(a.xml);
        if (!v) return { ok: false, message: `view "${a.name}" has no <view>` };
        if (!this.views) return { ok: false, message: 'views need the game window' };
        this.views.open(a.name, v, (b) => this.viewButton(b));
        return { ok: true, message: `view "${a.name}" open` };
      }
      case 'destroy-view': this.views?.close(a.name); return { ok: true, message: `view "${a.name}" closed` };
      case 'destroy-all-views': this.views?.closeAll(); return { ok: true, message: 'views closed' };
      case 'talk-to': {
        // VirindiTank's NPC Talk: use the NPC until a tell comes back from it (each use waits
        // TALK_USE_WAIT_MS for it). A safety limit (TALK_GIVE_UP_MS) ends it, and says so.
        const started = this.now();
        const tell = `^\\(tell\\) ${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} tells you`;
        for (let uses = 1; ; uses++) {
          if (this.profile !== p || this.stopRequested) return null;
          const since = this.api.currentSeq();
          const r = await this.api.use(a.name);
          if (!r.ok) return r;
          const said = await this.api.waitFor({ types: ['chat'], chatMatch: tell, sinceSeq: since }, TALK_USE_WAIT_MS);
          if (said.length) return { ok: true, message: `${a.name} answered${uses > 1 ? ` (after ${uses} uses)` : ''}` };
          if (this.now() - started >= TALK_GIVE_UP_MS) {
            const why = `${a.name} didn't answer in ${Math.round((this.now() - started) / 1000)} s (${uses} uses); NPC Talk gave up`;
            this.report(why, 'Warnings');
            return { ok: false, message: why };
          }
        }
      }
      // A rule's Chat Command that is VirindiTank's own (/vt …) goes to its command handler, not the server.
      case 'say': if (VT_COMMAND.test(a.text) && this.onVtCommand) { this.onVtCommand(a.text); return { ok: true, message: a.text }; } return this.api.say(a.text);
      case 'combat-mode': return this.api.combatMode(a.mode);
      case 'give': return this.api.give(a.item, a.to, a.count ?? null);
      case 'sell-by-loot-rules': {
        // No vendor named: the window already open (UtilityBelt's /ub autovendor).
        if (a.vendor) { const opened = await this.api.use(a.vendor); if (!opened.ok) return opened; }
        else if (!this.api.vendorOpen()) return { ok: false, message: 'no vendor window is open', idle: true };
        const me = this.lootCharacter();
        const ruled = (await this.api.bulkInventory()).filter((it) => (!bulkKeepReason(it, { ruled: true }) || heldBack(it, { ruled: true })) && lootRuleFor(p.loot, { name: it.name, value: it.value, burden: it.burden, palettes: this.api.itemPalettes(it.guid) }, me)?.action === 'sell');
        const sells = ruled.filter((it) => !bulkKeepReason(it, { ruled: true }));
        // Your Ust, your own gear, and gear not clearly worse than it, whatever the rule says: once each.
        for (const it of ruled) { const why = heldBack(it, { ruled: true }); if (why && !this.sellHeld.has(it.guid)) { this.sellHeld.add(it.guid); this.report(`Kept ${it.name} unsold: ${why}`, 'Warnings'); this.note(`sell: kept ${it.name} #${it.guid.toString(16)}: ${why}`); } }
        const sold: string[] = [];
        // A refusal about you (no slot or no strength for the coins) is the same for every item: said, and no more are sent.
        let barred = '';
        for (const it of sells) {
          const r = await this.api.sell(it.guid, null);
          if (r.ok) sold.push(it.name);
          else if (r.noRoom || r.tooHeavy) { barred = r.message.split('\n').at(-1) ?? ''; break; }
        }
        this.stats.sold += sold.length;
        if (sold.length) this.report(`Sold ${sold.length} item${sold.length > 1 ? 's' : ''} to ${a.vendor}`);
        if (barred) return { ok: sold.length > 0, message: `${sold.length ? `sold ${sold.join(', ')}; then ` : 'sold nothing: '}${barred}` };
        return { ok: true, message: sold.length ? `sold ${sold.join(', ')}` : 'nothing to sell', ...(sold.length ? {} : { idle: true }) };
      }
      case 'wait': await sleep(a.seconds * 1000); return { ok: true, message: `waited ${a.seconds} s` };
      case 'unsupported': return { ok: false, message: `can't run: ${a.what}` };
      case 'call-state':
        this.callStack.push(a.returnTo);
        return this.act({ kind: 'set-state', state: a.state }, p);
      case 'return': {
        const back = this.callStack.pop();
        if (!back) return { ok: false, message: 'nothing to return to' };
        return this.act({ kind: 'set-state', state: back }, p);
      }
      case 'load-route': {
        const route = p.routes.find((r) => r.name === a.route);
        if (!route) return { ok: false, message: `no route "${a.route}"` };
        this.reversed = false;
        this.nav = this.loadNav(route);
        return { ok: true, message: `loaded route "${route.name}" (${route.points.length} points${this.nav.i ? `; starts at point ${this.nav.i + 1}, the nearest` : ''})` };
      }
      case 'set-setting': this.settings[a.name] = a.value; return { ok: true, message: `${a.name} = ${String(a.value)}` };
      case 'set-watchdog': this.watchdog = { state: a.state, meters: a.meters, seconds: a.seconds, samples: [] }; return { ok: true, message: `watchdog: "${a.state}" if still for ${a.seconds} s` };
      case 'clear-watchdog': this.watchdog = null; return { ok: true, message: 'watchdog cleared' };
      case 'jump': {
        if (a.heading !== undefined) { this.api.turn(a.heading); await sleep(400); }
        // The action's walk is the meta's Shift (VTank / MagTools jump with Shift): the key itself, not a pace.
        const r = this.api.jump({ holdMs: a.holdMs, forward: a.forward, shift: !!a.walk });
        await sleep((a.holdMs ?? 350) + 900); // the jump's flight
        return r;
      }
      case 'load-loot': {
        const set = p.lootSets?.[a.set];
        if (!set) return { ok: false, message: `no loot set "${a.set}"` };
        p.loot = set;
        this.activeLootSet = a.set;
        return { ok: true, message: `loot set "${a.set}" (${set.length} rules)` };
      }
      case 'expression': {
        if (!this.expressions) return { ok: false, message: `can't run expressions yet: ${a.expr}` };
        try { return { ok: true, message: `${a.expr} → ${this.expressions.run(a.expr)}` }; } catch (e) { return { ok: false, message: `expression failed: ${(e as Error).message}` }; }
      }
      case 'train': {
        // Round-robin, one raise per entry per pass, so the XP spreads over the plan instead of draining into its first line.
        const raised = new Map<string, { name: string; from: number; to: number; n: number }>();
        const done = new Set<number>();
        let spent = 0;
        let stop = '';
        for (let pass = 0; pass < 500 && done.size < a.plan.length; pass++) {
          a.plan.forEach((e, i) => {
            if (done.has(i)) return;
            const r = this.api.raiseOnce(e.stat, e.upTo);
            if (!r.ok) { done.add(i); if (!r.reached) stop = r.message; return; }
            spent += r.cost;
            const prev = raised.get(r.name);
            raised.set(r.name, { name: r.name, from: prev?.from ?? r.from, to: r.to, n: (prev?.n ?? 0) + 1 });
          });
        }
        if (!raised.size) return { ok: true, message: stop || 'nothing to raise: the plan is met', idle: true };
        const list = [...raised.values()].map((x) => `${x.name} ${x.from} → ${x.to}`).join(', ');
        return { ok: true, message: `${list} (${spent.toLocaleString()} XP)${stop ? `; ${stop}` : ''}` };
      }
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Follow routes: how often the leader's position is taken, how far they can be seen, and how near a corner of their path counts as reached. */
export const FOLLOW_SAMPLE_MS = 250;
/** A Follow leg to a leader a storey up or down walks to within this of them (on their storey), whatever Follow/Nav Min says. */
export const STOREY_FOLLOW_M = 3;
const FOLLOW_SIGHT_M = 250;
const FOLLOW_CORNER_M = 1;
/** A portal the Follow couldn't take after its leader (refused, or the walk there failed) isn't tried again for this long (ms). */
const FOLLOW_PORTAL_RETRY_MS = 60_000;
/** A Follow whose walk to the leader's last placement found no way on foot stands this long (ms) before trying again. */
const FOLLOW_NO_WAY_MS = 15_000;
/** A leader last seen on the landscape this recently (ms) is gone after to that spot once out of the client's range. */
export const FOLLOW_LANDSCAPE_LAST_MS = 60_000;
/** …when they were at least this far from you (m) at the loss: half a landblock, where the client's 3×3 range can end. */
export const FOLLOW_LANDSCAPE_FAR_M = 96;
/** …and then this far on (m) the way they were heading. */
export const FOLLOW_LANDSCAPE_ON_M = 60;
/** The leader's heading is taken from a spot at least this far back on their way (m). */
const FOLLOW_HEADING_M = 3;
/** "NE" for a step of (dx east, dy north). */
function compassOf(dx: number, dy: number): string {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, dy) * 180) / Math.PI + 360) / 45) % 8];
}

/** The Follow route's leader among what you see: the player of that name first, else a creature (VirindiTank follows the selection). */
export function findLeader<T extends { name: string; kind: string; dying?: boolean }>(nearby: T[], who: string): T | undefined {
  const w = who.toLowerCase();
  const named = nearby.filter((o) => o.name.toLowerCase() === w && !o.dying);
  return named.find((o) => o.kind === 'player') ?? named.find((o) => o.kind === 'monster' || o.kind === 'npc' || o.kind === 'vendor');
}

/** Where a seen object is, in global metres, from your position and its distance and compass bearing. */
function leaderAt(me: { x: number; y: number }, o: { dist: number; bearing: number }): { x: number; y: number } {
  const r = (o.bearing * Math.PI) / 180;
  return { x: me.x + o.dist * Math.sin(r), y: me.y + o.dist * Math.cos(r) };
}

/**
 * Add the leader's latest position to their trail. A point in line with
 * the two before it (or, for a trail of one, with you and it) replaces the
 * last one, since a straight run is one leg: the trail keeps only the
 * corners of their path. Under a metre of movement is not recorded.
 */
export function addTrailPoint(trail: Array<{ x: number; y: number }>, at: { x: number; y: number }, me?: { x: number; y: number }): void {
  const last = trail[trail.length - 1];
  if (last && Math.hypot(at.x - last.x, at.y - last.y) < 1) return;
  const prev = trail[trail.length - 2] ?? (me && last && Math.hypot(last.x - me.x, last.y - me.y) >= 1 ? me : undefined);
  if (last && prev) {
    const a = Math.atan2(last.y - prev.y, last.x - prev.x);
    const b = Math.atan2(at.y - last.y, at.x - last.x);
    let d = Math.abs(a - b);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d < (15 * Math.PI) / 180) { trail[trail.length - 1] = at; return; }
  }
  trail.push(at);
  if (trail.length > 200) trail.splice(0, trail.length - 200);
}

/** Global metres as map coordinates precise to a few centimetres ("42.1234N, 33.5678E"; parseMapCoords reads them back). */
export function mapCoordsText(p: { x: number; y: number }): string {
  const ns = p.y / 240 - MAP_COORD_ORIGIN;
  const ew = p.x / 240 - MAP_COORD_ORIGIN;
  return `${Math.abs(ns).toFixed(4)}${ns < 0 ? 'S' : 'N'}, ${Math.abs(ew).toFixed(4)}${ew < 0 ? 'W' : 'E'}`;
}

