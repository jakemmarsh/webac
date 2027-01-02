/**
 * AGENT.vtank-window — VirindiTank's macro from its tabs: what the routine
 * engine's macro does for a profile with VirindiTank data (`profile.vtank`).
 * Each step asks the planners in VTank's order and does the first thing one
 * of them wants (docs/vtank-macro-behavior.md):
 *
 * 1. Critical pea splitting (Consumables tab components below SpellCompMin-Critical).
 * 2. Recharge (Vitals tab; spells, kits and food on the Consumables tab; the recharge boost after a switch to magic mode).
 * 3. Worn items' mana (RefillWornMana).
 * 4. Buffs due by RebuffTimeRemainingSeconds (VTank's automatic list, Extra Buff Spells, Blacklisted
 *    Buff Families), with a monster in range too; then pea splitting below SpellCompMin-Normal.
 * 5. Dispel a level-7 vuln on you (Cast Dispel Self, Use Dispel Items).
 * 6. Auto Fellow Mgmt.
 * 7. A pet (Summon Pets), then combat within Monster Range (Monsters tab: target, debuffs, attack; Items tab: the weapon).
 * 8. With nothing to fight: crafting, pea splitting below SpellCompMin-Idle and the idle buff top-off.
 * Last of all (the routine engine asks, after the route): RandomHelperBuffs.
 *
 * Monsters a cast or a shot can't reach are blacklisted, and ghosts set aside (targetTracker.ts);
 * every mode change waits for the server to take it (modeGate.ts).
 *
 * That is VTank's rule list (MOSS MacroRuleTable: BuffSelfNormal and SplitPeasNormal above the
 * POSTBUFF dispels, the helpers and the fellowship manager, all above Attack; BuffSelfIdle after it).
 * Before 2026-10-11 buffs waited for no monster in range, so they ran out in long fights, and the
 * dispel and fellowship steps came first of all.
 *
 * The planners are pure (buffPlan / rechargePlan / combatPlan); this reads
 * the agent API into their inputs and turns their answer into one action
 * through the UI's own paths. Spell families are built once per spell table,
 * so each era's own table decides what exists.
 */
import { sameExam } from '../itemRecord.ts';
import type { GearSpellsOff } from '../types.ts';
import { PropertyInt, VT_DAMAGE, resolveVtankIds, SPELL_FLAG_SELF_TARGETED, vtItemIs, vtOption, vtStoredValue, type PlanItem, type PlanSkill, type PlanSpell, type RoutineProfile, type Stance, type VtankProfileData } from '@ac/shared';
import { AgentApi, boltPlaceText, type BoltRoam, type BoltStep } from '../AgentApi.ts';
import { beyondSetting } from '../beyondVtank.ts';
import { mapCoordsText } from '../RoutineEngine.ts';
import type { AgentItem, AgentResult, AgentSpell } from '../types.ts';
import { buffTimeText, gearOffAdvice } from '../format.ts';
import { buildBuffFamilies, planBuffs, WEAPON_AURAS, type BuffFamilies, type BuffPlanInput, type WeaponAura } from './buffPlan.ts';
import { blowPoints, buildCombatFamilies, indexMonsterTable, matchMonsterRow, outOfAmmo, petUnusable, planCombat, planPet, type CombatAction, type CombatFamilies, type CombatInput, type CombatMonster, type MonsterFacts } from './combatPlan.ts';
import { FellowManager } from './fellowManager.ts';
import { inMonsterRange, straightDist } from './monsterRange.ts';
import type { RechargeMark, StarveKind } from './attackStarve.ts';
import { buildRechargeFamilies, manaTransferWorth, planRecharge, restoringSpell, type RechargeFamilies, type RechargeInput } from './rechargePlan.ts';
import { planPeaSplit, type SplitTier } from './peaPlan.ts';
import { idleCraftCategory, indexRecipes, planCraft, type CraftRow } from './craftPlan.ts';
import { autoAttackPower } from './attackPower.ts';
import { activeUbNet, type UbNet } from '../ubNet.ts';
import type { HelperTarget } from './rechargePlan.ts';
import { componentCounts, componentKey, outOfText, shortagesOf, type Shortage, type SupplySpell } from '../supplies.ts';
import { castConfirmed, castReplyLines, castTargetsNamed, COMPONENTS_MISSING, TARGET_MISSING } from './castReply.ts';

/** The server's refusal for lack of mana (ACE Player_Magic, the same words on GDLE and the 1999 server). */
const NOT_ENOUGH_MANA = /don't have enough mana/i;
/** The macro's own hold while mana comes back: not a cast, so not a buff's miss. */
const MANA_WAIT = 'not enough mana';
import { ItemBuffLedger, type ItemRef } from './itemBuffLedger.ts';
import { HIT_ENVIRONMENT, INVALID_TARGET, TargetTracker, type TrackerSettings } from './targetTracker.ts';
import { BUGGED_COMBAT_STATE, ModeGate } from './modeGate.ts';
import type { CombatModeName } from '../AgentApi.ts';
import { isQuickBuff, itemCooldown, planBuffItem, rebuffThreshold, VT_GEM_FOOD_ITEMS } from './buffItems.ts';
import type { DrainRow } from './drainPlan.ts';
import { itemCastLine } from './itemDebuffs.ts';
import { itemsNamed, plainCastLine } from '../castLines.ts';
import { useWouldPutOn } from './itemUse.ts';
import { ENCAPSULATED_SPIRIT, isSummoningEssence, petRefusal, planPetRefill, SUMMONING_SKILL } from './petRefill.ts';
import type { PetEvent } from '../../telemetry/AutomationReporter.ts';
import { carriedWeaponKind, weaponKind, wieldedWeapon, wornShield, type WieldedKind } from './wieldedWeapon.ts';

/** A spell that dispels negative Life Magic (by its description in the era's own SpellTable). */
export const isLifeDispel = (desc: string): boolean => /dispels?\b[^.]*\bnegative\b[^.]*\blife magic\b/i.test(desc);

/**
 * Which of VirindiTank's dispel options can ever act in this era: Cast Dispel
 * Self needs a self dispel of negative Life Magic in the era's SpellTable
 * ("… from the caster": Eradicate Life Magic Self in end of retail and Dark
 * Majesty); Use Dispel Items needs an item spell that is such a dispel, so
 * any negative Life Magic dispel at all. The 1999 table has no dispel spells,
 * so both are hidden there. An unknown table (not loaded yet) hides nothing.
 */
export function dispelOptionsAvailable(table: { spells: Map<number, { desc: string }> } | null): { CastDispelSelf: boolean; UseDispelItems: boolean } {
  if (!table) return { CastDispelSelf: true, UseDispelItems: true };
  let any = false;
  let self = false;
  for (const s of table.spells.values()) {
    if (!isLifeDispel(s.desc ?? '')) continue;
    any = true;
    if (/\bfrom the caster\b/i.test(s.desc)) { self = true; break; }
  }
  return { CastDispelSelf: self, UseDispelItems: any };
}

/** One thing to do, and doing it. */
/** A spell the pack can't pay for, and what is missing. */
export interface SpellShort { spell: string; missing: Shortage[] }

/** What the macro does in place of a spell it would cast if the pack could pay for it (VtMacro.onFallback). */
export interface SpellFallback {
  /** "casting Force Bolt V instead of Force Bolt VI", "using Healing Kit instead of Heal Self VI", "going without Imperil Other VI". */
  doing: string;
  /** The spell it can't pay for. */
  wanted: SupplySpell;
  missing: Shortage[];
}

export interface VtStep { label: string; run: () => Promise<AgentResult>; /** A buff step's spell, for the log when it waits (fightHold). */ spell?: string; /** …and the seconds left of it on you or your gear; null: not on. */ left?: number | null; /** Only a line for the log: nothing is done, so a stall goes on (RoutineEngine.watchCombatIdle). */ note?: boolean; /** What it is to the count of steps that hold the attack up (attackStarve.ts); unset: read off the label. */ does?: StarveKind; /** A recharge's setting. */ mark?: RechargeMark }

const VITAL_NAMES = ['health', 'stamina', 'mana'] as const;
const num = (v: unknown, d: number): number => { const n = Number(v); return Number.isFinite(n) ? n : d; };
/** A VTank option's value from the profile's settings (any case), else VTank's default. */
const opt = (settings: Record<string, string | number | boolean>, name: string): string | number | boolean => {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(settings)) if (k.toLowerCase() === want) return vtStoredValue(name, v);
  return vtOption(name)!.default;
};

/**
 * The game's school names ("War", as the agent reports them) as the planners and the skill table name
 * them ("War Magic"). Before 2026-10-11 the short names reached the planners, so no spell matched its
 * school's skill and the live macro never cast (the tests fed full names).
 */
const FULL_SCHOOL: Record<string, string> = { war: 'War Magic', life: 'Life Magic', item: 'Item Enchantment', creature: 'Creature Enchantment', void: 'Void Magic' };
export const fullSchoolName = (s: string): string => FULL_SCHOOL[s.trim().toLowerCase()] ?? s;

export class VtMacro {
  private table: unknown = null;
  private fam: { buff: BuffFamilies; recharge: RechargeFamilies; combat: CombatFamilies } | null = null;
  /** Debuffs this macro cast (the Monsters tab's recast timing). */
  readonly castLog: Array<{ guid: number; category: number; at: number; duration: number }> = [];
  /** Consumables already sent for examination (their kit / food properties). */
  private asked = new Set<number>();
  /** Monsters this macro attacked or cast at, by guid (their deaths are its kills, for looting). */
  private fought = new Map<number, { name: string; at: number }>();
  private eventMark = 0;
  /**
   * Force Buff: the families recast in this forced round (their enchantment
   * seen landing) and the tries at each (null: not forcing). A family counts
   * done only once its enchantment is on: a fizzle or a lost cast is tried
   * again, up to FORCE_TRIES casts.
   */
  private forced: { done: Set<number>; tries: Map<number, number> } | null = null;
  /** VirindiTank's Force Buff: recast every buff in the list now, whatever time is left; pausing holds the round. */
  forceBuff(): void { this.forced = { done: new Set(), tries: new Map() }; }
  cancelForceBuff(): void { this.forced = null; }
  get forcing(): boolean { return this.forced !== null; }
  /** The target the last attack order went to (not sent again while that fight goes on). */
  private lastAttack: { guid: number; at: number } | null = null;
  /** Magic-mode attempts the server turned back (ACE: no wand wielded), and when spells are left out until. */
  private magicTries: number[] = [];
  /** The era's recipes (loaded on the first craft), and when the last craft was sent (one at a time). */
  private recipes: Map<string, CraftRow[]> | null = null;
  private recipesAsked = false;
  private craftAt = -Infinity;
  /** The era's monster table (Auto's weak element, the streak finisher's max health), asked for once. */
  private monsterFacts: ((name: string) => MonsterFacts | undefined) | undefined;
  private monstersAsked = false;
  /** While the table loads (a lazily imported chunk): the first fight waits for it rather than choosing blind. */
  private monstersLoading: Promise<void> | null = null;
  /** The era's special ammunition (UseSpecialAmmo's kinds by name), asked for with the monster table. */
  private specialAmmo: Map<string, number> | null = null;
  /** The last blow you landed on each monster you fought (combat text), by guid, and how far the chat has been read. */
  private blows = new Map<number, number>();
  private blowMark = 0;
  /** How far the chat has been read for spells landing on (or wearing off) your gear (noteGearLines). */
  private gearMark = 0;
  /** The spell table's spells by lower-case name, for the gear lines (built once per table). */
  private spellsByName: { table: unknown; byName: Map<string, { id: number; category: number; power: number; duration: number }> } | null = null;
  /** The era's drains and martyrs (Drain Auto's plan; tools/build-drain-tables.ts), once loaded. */
  private drainRows: DrainRow[] | null = null;
  /** Monsters the server answered "You fail to affect …" for: immune to spells that aren't projectiles (no more debuffs). */
  private magicImmune = new Set<number>();

  /** Line-of-fire answers by monster, kept half a second (each is a sweep through the world's collision). */
  private lofSeen = new Map<number, { at: number; blocked: boolean | null }>();
  private lineOfFire(guid: number): boolean | null {
    const t = this.now();
    const had = this.lofSeen.get(guid);
    if (had && t - had.at < 500) return had.blocked;
    if (this.lofSeen.size > 100) for (const [g, v] of this.lofSeen) if (t - v.at >= 500) this.lofSeen.delete(g);
    const blocked = this.api.lineOfFireBlocked(guid);
    this.lofSeen.set(guid, { at: t, blocked });
    return blocked;
  }

  /**
   * Why the macro's attacks may not have touched monster `guid` (the HP tracker's "health hasn't changed"), when the
   * client can tell: the last cast at it refused for a wall (blocked), no line of fire now (UseProjectileAwareness's
   * test), a storey up or down indoors, or past Monster Range. Null when nothing says (then it may be a ghost).
   */
  private unhitWhy(guid: number, seen: ReadonlyArray<{ guid: number; dist: number; dz: number; attackingYou?: number; castingAtYou?: unknown }>, indoors: boolean, range: number): string | null {
    const o = seen.find((x) => x.guid === guid);
    if (this.blocked.get(guid)?.why === 'line') return 'your casts at it were refused for no line of fire (a wall or the floor between you)';
    if (!o) return null;
    if (this.lineOfFire(guid) === true) return 'there is no line of fire to it from where you stand (a wall or the floor between you)';
    if (indoors && Math.abs(o.dz) >= AgentApi.OTHER_FLOOR_M) return `it is ${Math.abs(o.dz).toFixed(0)} m ${o.dz > 0 ? 'up' : 'down'}, on another floor`;
    if (!inMonsterRange(o, range)) return `it is out of reach: ${straightDist(o).toFixed(0)} m off, past Monster Range (${range} m)`;
    return null;
  }

  /** The monster of that name the macro fought most recently. */
  private foughtNamed(name: string): number | null {
    let best: { guid: number; at: number } | null = null;
    for (const [guid, f] of this.fought) if (f.name.toLowerCase() === name.toLowerCase() && (!best || f.at > best.at)) best = { guid, at: f.at };
    return best?.guid ?? null;
  }

  /**
   * Spell lines about the monsters the macro fights: "You fail to affect X with Y" (ACE and ClassicACE
   * Player_Magic / WorldObject_Weapon NonProjectileMagicImmune) or "You fail to affect X because X cannot be
   * harmed!" (AC1999 SpellcastingManager.cpp) marks X immune to debuffs; "<item> cast <debuff> on X"
   * (a caster's spell or a weapon's proc; itemDebuffs.itemCastLine) logs that debuff on X for its duration.
   * True when the line was one of these.
   */
  private noteSpellLine(line: string): boolean {
    const immune = /^You fail to affect (.+?) (?:with .+|because .+)$/.exec(line);
    if (immune) { const g = this.foughtNamed(immune[1]); if (g !== null) this.magicImmune.add(g); return true; }
    const c = itemCastLine(line);
    if (!c || /^you$/i.test(c.caster)) return false;
    const guid = this.foughtNamed(c.target);
    const table = this.api.spellTableData();
    if (guid === null || !table) return false;
    for (const [, sp] of table.spells) {
      if (sp.name.toLowerCase() !== c.spell.toLowerCase() || !(sp.duration && sp.duration > 0)) continue;
      this.castLog.push({ guid, category: sp.category, at: this.now(), duration: sp.duration });
      return true;
    }
    return false;
  }

  /**
   * Loads the monster table on first use, and reads new combat lines: the blows you landed (the streak
   * finisher's bar; a blow also clears the monster's miss count), and "Your missile attack hit the
   * environment." after a weapon attack (a miss on the monster it went to: the blacklist's count).
   */
  private noteFights(settings: Record<string, string | number | boolean>): void {
    if (!this.monstersAsked) {
      this.monstersAsked = true;
      this.monstersLoading = this.api.monsterTable().then((t) => { if (t) this.monsterFacts = indexMonsterTable(t); }, () => undefined).finally(() => { this.monstersLoading = null; });
      // No table from the host: Drain Auto keeps casting the best drain (combatPlan); an era's empty table means no drains.
      void this.api.drainTable().then((t) => { this.drainRows = t; }, () => undefined);
      void this.api.specialAmmoTable().then((t) => { this.specialAmmo = new Map((t ?? []).map(([n, m]) => [n.toLowerCase(), m])); }, () => undefined);
    }
    for (const e of this.api.eventsSince(this.blowMark)) {
      this.blowMark = Math.max(this.blowMark, e.seq);
      if (e.type !== 'chat') continue;
      if (this.noteSpellLine(e.text.replace(/^\([a-z]+\) /i, '').trim())) continue;
      // A shot from a bow or a thrown weapon (a spell's miss is its unanswered cast: noteCastAt).
      if (HIT_ENVIRONMENT.test(e.text.replace(/^\([a-z]+\) /i, '').trim()) && this.lastTarget !== null && this.lastWasAttack) {
        const f = this.fought.get(this.lastTarget);
        const n = f ? this.targets.miss(this.lastTarget, f.name, trackerSettings(settings)) : null;
        if (n) this.notices.push(n);
        continue;
      }
      // The line names a monster, not a guid: the one of that name fought most recently.
      let best: { guid: number; at: number; pts: number } | null = null;
      for (const [guid, f] of this.fought) {
        const pts = blowPoints(e.text, f.name);
        if (pts !== null && (!best || f.at > best.at)) best = { guid, at: f.at, pts };
      }
      if (best) { this.blows.set(best.guid, best.pts); this.targets.reached(best.guid); }
    }
    for (const g of this.blows.keys()) if (!this.fought.has(g)) this.blows.delete(g);
  }

  /**
   * VirindiTank's AutoCraftItems (craftPlan.ts): one of every Consumables / Items entry you've run out of,
   * then (idle) kits and foods up to their IdleCraftCount_*. Crafting is done in peace mode, one use at a time.
   */
  private craftStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, stance: Stance, idle: boolean): VtStep | null {
    if (!opt(settings, 'AutoCraftItems')) return null;
    if (!this.recipes) {
      if (!this.recipesAsked) { this.recipesAsked = true; void this.api.craftTable().then((t) => { this.recipes = indexRecipes(t ?? []); }); }
      return null;
    }
    if (!this.recipes.size || this.now() - this.craftAt < 3000) return null;
    const inv = this.api.inventory();
    // UseSpecialAmmo also gates crafting special ammunition (VTank: "craft and use"); the era's table names it.
    const allowedAmmo = Math.trunc(Number(opt(settings, 'UseSpecialAmmo')) || 0);
    const specialOff = (n: string) => { const m = this.specialAmmo?.get(n.toLowerCase()) ?? 0; return m !== 0 && (m & allowedAmmo) === 0; };
    const names = [...p.vtank.consumables, ...p.vtank.items.map((x) => x.name)].filter((n) => !/ Pea$/i.test(n) && n !== '[All Peas]' && !specialOff(n));
    const counts = new Map<string, { name: string; count: number }>();
    const want = (name: string, count: number) => { const k = name.toLowerCase(); const had = counts.get(k); if (!had || had.count < count) counts.set(k, { name, count }); };
    for (const n of names) want(n, 1);
    if (idle) {
      for (const n of p.vtank.consumables) {
        const carried = inv.find((i) => i.name.toLowerCase() === n.toLowerCase());
        const cat = idleCraftCategory(n, carried ? this.api.itemData(carried.guid)?.int?.[89] : undefined);
        if (cat) want(n, Math.max(0, Math.round(Number(opt(settings, `IdleCraftCount_${cat}`)) || 0)));
      }
    }
    const step = planCraft({
      recipes: this.recipes, skills: this.api.skillList(), want: [...counts.values()],
      items: inv.filter((i) => i.where !== 'equipped').map((i) => ({ guid: i.guid, name: i.name, ...(i.stack !== undefined ? { stack: i.stack } : {}) })),
      fletchExcess: Number(opt(settings, 'ArrowheadFletchDiffExcessThreshold')) || 0,
    });
    if (!step) return null;
    if (stance !== 'peace') return { label: `craft: to make ${step.result}: switching to peace mode`, run: () => this.switchMode(p, 'peace') };
    // A recipe on two of the same thing, one stack carried: split one off; the next decision crafts.
    // A split needs a free main-pack slot (it goes nowhere else: AgentApi.mainPackFree): with none the client refuses it ("… is completely full!") every time, and the
    // 1 s re-ask after a split printed that each second (BUG.autowield-full-pack-spam sweep). A refused split waits the
    // full craft gate.
    if (step.split) {
      if (this.api.mainPackFree() <= 0) return null;
      const s = step.split;
      return { label: `craft: ${step.why}`, run: async () => { const r = this.api.splitStack(s.guid, 1); this.craftAt = r.ok ? this.now() - 2000 : this.now(); return r; } };
    }
    return { label: `craft: ${step.why}`, run: async () => {
      this.craftAt = this.now();
      const res = this.api.useOn(step.first.guid, step.second.guid);
      if (!res.ok) return res;
      // The server's "chance of success" confirmation (when the character has it on): VTank answers it, so do we.
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const d = this.api.openDialogs().find((x) => x.buttons.some((b) => /^yes$/i.test(b)) && /chance|craft|make|combine/i.test(x.text));
        if (d) return this.api.dialog('Yes');
      }
      return res;
    } };
  }
  /**
   * Monsters an order was refused at, set aside until then (VTank moves on to another target): a cast with no line of
   * fire ('line'), a cast beyond the spell's range ('range', from `dist`: over as soon as it is a metre nearer), or an
   * attack the client wouldn't start ('attack': another floor, a drop, a fellow left behind). Asked again at every pass,
   * the same order came back refused about once a second while others stood in reach (BUG.routine-bolt-refusal-stall).
   * A bolt refused for the last two having done nothing is no entry here: AgentApi.boltRefused holds that, and ends it
   * when you or the monster moves.
   */
  private blocked = new Map<number, { until: number; why: 'line' | 'range' | 'attack'; dist?: number; said?: string }>();
  /** How long a refused order's monster is set aside (ms). */
  static readonly REFUSED_ASIDE_MS = 15_000;
  /**
   * SeekLineOfFire by monster: its last move or note (`at`), the moves since a line last opened to it, when it was first
   * without a line and last looked at, the walks by the doorways to it, and once those are spent, until when it is left
   * out of play (`rest`, from `restDist`).
   */
  private lineSeek = new Map<number, { at: number; moves: number; said: number; since: number; seen: number; walks: number; rest: number; restDist: number }>();
  /**
   * Monsters the last pass planned nothing for, and why, in words for the log (idleWhy). `aside`: there is nothing to do
   * about it now (setAside); not so for one whose line is still waited for (SeekLineOfFire).
   */
  private unplanned = new Map<number, { why: string; aside: boolean; short?: SpellShort }>();
  /** Why the last pass planned no fight at all, whatever the monster (no spell table yet, the leader past the leash), or null. */
  private passWhy: string | null = null;
  /** SeekLineOfFire moves at one monster at most this often (ms), and this many times before it only waits (and says so). */
  static readonly LINE_SEEK_EVERY_MS = 3000;
  static readonly LINE_SEEK_MOVES = 2;
  /** SeekLineOfFire's "no line, waiting" note for one monster comes again after this long (ms). */
  static readonly LINE_SEEK_SAY_MS = 30_000;
  /** Without a line this long (ms), and no step for one, the monster isn't coming round: walked to by the doorways, or left. */
  static readonly LINE_WAIT_MS = 15_000;
  /** Those walks: how many at one monster, how long one may take (ms), and the longest way one takes (m). */
  static readonly LINE_WALKS = 2;
  static readonly LINE_WALK_MS = 30_000;
  static readonly LINE_WALK_MAX_M = 60;
  /** Where such a walk ends: this near it (m) with an open line, or Monster Range when that is less. */
  static readonly LINE_WALK_WITHIN_M = 8;
  /** Then it is left out of play this long (ms), and longer while it stays where it was (within LINE_REST_MOVED_M, m). */
  static readonly LINE_REST_MS = 60_000;
  static readonly LINE_REST_MOVED_M = 3;

  /** A bolt at it would be refused: the last two from these spots did nothing (AgentApi.boltRefused). Bolts only: no matter to an arrow or a sword. */
  private boltRefused(guid: number, stance: Stance): boolean { return stance !== 'missile' && this.api.boltRefused(guid) && !this.fightsMelee(stance); }

  /**
   * Whether the macro has nothing to do about this monster now: whatever the planner leaves out (blacklisted or a ghost,
   * given up on for a line of fire, behind a wall and after nobody, an order at it just refused, its row's priority -1 or
   * no attack to make on it: `unplanned`). The engine doesn't count it as a fight in Monster Range, so the loot, salvage
   * and idle work it would hold up go on. The macro fights it again the moment the reason ends: every pass looks again.
   */
  setAside(guid: number): boolean { return this.targets.excluded(guid) || (this.lineSeek.get(guid)?.rest ?? 0) > this.now() || !!this.unplanned.get(guid)?.aside; }

  /** Why the macro plans nothing for this monster now, for the log and the idle warning (RoutineEngine.watchCombatIdle). */
  idleWhy(guid: number): string {
    const rest = (this.lineSeek.get(guid)?.rest ?? 0) - this.now();
    return this.passWhy ?? this.targets.why(guid)
      ?? (rest > 0 ? `there is no line of fire to it (a wall or object between you): left alone for ${Math.ceil(rest / 1000)} s more, or until a line opens` : null)
      ?? this.unplanned.get(guid)?.why ?? VtMacro.NO_ATTACK;
  }
  /** The attack spell the last pass had for this monster but the pack can't pay for, with what is missing; null for any other reason. */
  spellShort(guid: number): SpellShort | null { return this.unplanned.get(guid)?.short ?? null; }
  /** Whether the last pass that could not attack had a self heal the pack pays for. */
  healsBySpell = false;
  /** The last pass that looked for an attack found none, for want of components. */
  private shortOfAttacks = false;
  private static readonly NO_ATTACK = 'the macro has nothing it can attack with (no weapon, attack spell or ammunition it can use)';
  /** GuardWalkDistance: no line to it for this long (ms), before the walk; and one walk at one monster in this long. */
  static readonly GUARD_WAIT_MS = 10_000;
  static readonly GUARD_AGAIN_MS = 60_000;
  /** Tries at the walk back, this far apart (ms), before where it ended is the guard's place. */
  static readonly GUARD_BACK_TRIES = 3;
  static readonly GUARD_BACK_EVERY_MS = 5000;
  /** Where a guard in place stood before its walk after a line (GuardWalkDistance), until it is back; null: it is there. */
  private guardPost: { x: number; y: number; z: number; tries: number; at: number } | null = null;
  /** When it last looked for such a walk, by monster, and how many it took with no line opening since (LINE_WALKS at most). */
  private guardWalked = new Map<number, { at: number; n: number }>();
  /** The place a guard left is no longer its to go back to: a new run, or you moved the character yourself. */
  leavePost(): void { this.guardPost = null; }

  /**
   * GuardWalkDistance (beyondVtank.ts): the walk by the doorways of a guard in place (navigation off) to a monster hitting,
   * casting at or coming for it that no line has opened to for GUARD_WAIT_MS, or null. Only from its own place: the next one waits until it is back.
   */
  private guardWalk(want: { guid: number; attackingYou?: number; castingAtYou?: unknown; comingAtYou?: string }, since: number, guard: number, stance: Stance, range: number, settings: Record<string, string | number | boolean>): { len: number; run: () => Promise<AgentResult> } | null {
    const now = this.now();
    if (!(guard > 0) || (!want.attackingYou && !want.castingAtYou && !want.comingAtYou) || this.guardPost || now - since < VtMacro.GUARD_WAIT_MS) return null;
    const last = this.guardWalked.get(want.guid) ?? { at: -Infinity, n: 0 };
    if (now - last.at < VtMacro.GUARD_AGAIN_MS || last.n >= VtMacro.LINE_WALKS) return null;
    if ((stance !== 'magic' && wieldedWeapon(this.api.inventory())?.kind !== 'caster') || this.staysPut?.() || this.belowMark(settings)) return null;
    const tried = { at: now, n: last.n };
    this.guardWalked.set(want.guid, tried);
    if (this.guardWalked.size > 100) this.guardWalked.delete(this.guardWalked.keys().next().value!);
    const way = this.api.lineWalk(want.guid, guard), from = this.api.self()?.pos;
    if (!way || !from) return null;
    return { len: way.len, run: async () => {
      tried.n++;
      this.guardPost = { ...from, tries: 0, at: -Infinity };
      const r = await this.walkForLine(want.guid, range, settings, () => {
        const me = this.api.self()?.pos;
        return me && Math.hypot(me.x - from.x, me.y - from.y) > guard ? `past GuardWalkDistance (${guard} m)` : null;
      });
      if (VtMacro.WALK_TAKEN.test(r.message)) this.guardPost = null;
      return r;
    } };
  }
  /** A walk another order (yours) ended: where to stand is yours to say. */
  private static readonly WALK_TAKEN = /interrupted|replaced by|you died|took over/;

  /** The walk back to the place a guard left (guardWalk), once there is nothing to fight or loot; null when it is there. */
  private guardBackStep(settings: Record<string, string | number | boolean>, me: { x: number; y: number; z: number }): VtStep | null {
    const post = this.guardPost;
    if (!post) return null;
    const off = Math.hypot(me.x - post.x, me.y - post.y);
    // There; or a portal, a recall or a hold since: no place to go back to.
    if ((off <= 1.5 && Math.abs(me.z - post.z) < AgentApi.OTHER_FLOOR_M) || off > VtMacro.LINE_WALK_MAX_M || this.staysPut?.()) { this.guardPost = null; return null; }
    if (this.now() - post.at < VtMacro.GUARD_BACK_EVERY_MS) return null;
    return { label: `back to the place it guards (${off.toFixed(0)} m, GuardWalkDistance)`, run: async () => {
      const stop = this.walkStop(settings);
      let gaveUp = false;
      const r = await this.api.walkTo(mapCoordsText(post), { within: 1, z: post.z, timeoutMs: VtMacro.LINE_WALK_MS, flee: true, giveUp: () => { const why = stop(); gaveUp ||= why !== null; return why; } });
      post.at = this.now();
      if (r.ok || VtMacro.WALK_TAKEN.test(r.message)) this.guardPost = null;
      else if (!gaveUp && ++post.tries >= VtMacro.GUARD_BACK_TRIES) {
        this.guardPost = null;
        return { ok: false, message: `${r.message.split('\n')[0]}: ${post.tries} tries did not get back, so it guards here now` };
      }
      return r;
    } };
  }

  /** The routine holds a position (or stands for a server switch): no walk off after a line of fire. */
  staysPut?: () => boolean;

  /**
   * Beyond VTank (SeekLineOfFire, beyondVtank.ts): the step for a caster (magic mode, or a caster wielded; not melee or a
   * bow) whose bolts reach none of the monsters fighting it: one hitting you, running at you or on a fellow within
   * Monster Range, whose line of fire is blocked (UseProjectileAwareness's test, or a cast refused for it). It walks to
   * the nearest spot within 3 m with an open line, else beside the fellow whose place has one (AgentApi.lineOfFireMove);
   * with neither, or after LINE_SEEK_MOVES moves that opened none, the routine's log says so and it waits. After
   * LINE_WAIT_MS of that it walks to it by the doorways (`mayWalk`: navigation on, indoors, no position held; walkTo's
   * line=true, as ac_walk_to line=true), LINE_WALKS times at most, and then leaves it out of play (setAside): one on the
   * floor above or below can't come to you either, and the wait for it never ended (cells 0xDA740102 / 0xDA740104,
   * BUG.routine-waits-other-floor). A monster your bolts did nothing to (boltRefused; its line is open by the client's
   * world) gets a step aside instead (AgentApi.boltStepAside; a walk to open floor near by when there is no room for one and
   * `roam` allows it), and with neither, or this setting off, the bolt
   * again from here: standing under its blows is worse. TargetTracker's blacklist bounds that. "Arcanist
   * fights" stood silent 50 s with a Dread Mu-miyah 4 m off running at him behind a wall, its every pass planning nothing,
   * until Bulwark fetched it through a door; Arcanist's hand bolt was refused with no spot within 3 m (Mountain Keep,
   * 2026-10-19 15:33:04–15:34:10Z). Null when there is nothing so placed, or a line is open to it.
   */
  private seekLineStep(settings: Record<string, string | number | boolean>, stance: Stance, seen: ReadonlyArray<{ guid: number; name: string; dist: number; dz: number; bearing: number; attackingYou?: number; castingAtYou?: unknown; comingAtYou?: string }>, range: number, aware: boolean, mayWalk: boolean, guard: number, roam: BoltRoam | null): VtStep | null {
    if (this.fightsMelee(stance)) return null;
    const seeks = beyondSetting(settings, 'SeekLineOfFire');
    const onFellow = this.monstersOnFellows();
    const now = this.now();
    const refused = (g: number): boolean => this.boltRefused(g, stance);
    const fighting = seen.filter((o) => inMonsterRange(o, range) && (!!o.attackingYou || !!o.comingAtYou || onFellow.has(o.guid) || refused(o.guid) || (guard > 0 && !!o.castingAtYou)) && !this.targets.excluded(o.guid) && (this.allowTarget?.(o) ?? true));
    const noLine = (g: number): boolean => this.blocked.get(g)?.why === 'line' || (aware && this.lineOfFire(g) === true);
    // One with an open line is the planner's to fight: nothing to seek. One out of sight or range a while starts afresh.
    for (const o of fighting) if (!noLine(o.guid) && !refused(o.guid) && this.lineOfFire(o.guid) !== true) { this.lineSeek.delete(o.guid); this.guardWalked.delete(o.guid); }
    for (const [g, r] of this.lineSeek) if (r.rest <= now && now - r.seen > VtMacro.LINE_REST_MS) this.lineSeek.delete(g);
    const wants = fighting.filter((o) => noLine(o.guid) || refused(o.guid)).sort((a, b) => (b.attackingYou ? 1 : 0) - (a.attackingYou ? 1 : 0) || straightDist(a) - straightDist(b));
    for (const want of wants) {
      const id = `${want.name} #${want.guid.toString(16)}`;
      const how = want.attackingYou ? 'hitting you' : guard > 0 && want.castingAtYou ? 'casting at you' : onFellow.has(want.guid) ? 'on a fellow' : want.comingAtYou ? 'running at you' : 'not on you';
      let rec = this.lineSeek.get(want.guid) ?? { at: -Infinity, moves: 0, said: -Infinity, since: now, seen: now, walks: 0, rest: 0, restDist: 0 };
      if (!noLine(want.guid)) {
        const label = `combat: your bolts from here do nothing to ${id} (${want.dist.toFixed(1)} m, ${how})`;
        const step = seeks && !this.staysPut?.() ? this.api.boltStepAside(want.guid, rec.moves, roam) : null;
        // A walk to another place starts the count of steps again there; how many such walks is the api's to bound.
        if (step && (step.place || rec.moves < VtMacro.LINE_SEEK_MOVES)) {
          this.lineSeek.set(want.guid, { ...rec, at: now, seen: now, moves: step.place ? 0 : rec.moves + 1 });
          return this.stepAside(label, step, settings);
        }
        return { label, run: async () => { this.api.forgetBoltMisses(want.guid); return { ok: true, message: `${!seeks ? 'SeekLineOfFire is off' : this.staysPut?.() ? 'the routine holds its position' : rec.moves ? `${rec.moves} steps aside got nowhere` : 'no room to step aside'}: trying it again from here` }; } };
      }
      if (!seeks) continue;
      const late = now - rec.seen > VtMacro.LINE_WAIT_MS;
      const fetch = now - rec.at < VtMacro.LINE_SEEK_EVERY_MS ? null : this.guardWalk(want, late ? now : rec.since, guard, stance, range, settings);
      if (fetch) {
        this.lineSeek.set(want.guid, { ...rec, at: now, seen: now });
        return { label: `combat: no line of fire to ${id} (${want.dist.toFixed(0)} m, ${how}): walking to it by the doorways (about ${Math.round(fetch.len)} m) for one, then back here (GuardWalkDistance)`, run: fetch.run };
      }
      if (rec.rest > now) { rec.seen = now; continue; }
      if (rec.rest) {
        // Rested: still where it was, it is still out of reach; else a fresh start.
        if (Math.abs(straightDist(want) - rec.restDist) < VtMacro.LINE_REST_MOVED_M) { this.lineSeek.set(want.guid, { ...rec, seen: now, rest: now + VtMacro.LINE_REST_MS }); continue; }
        rec = { ...rec, moves: 0, walks: 0, rest: 0, since: now };
      }
      // A route walked past it and back is no wait.
      if (late) rec = { ...rec, since: now };
      rec.seen = now;
      this.lineSeek.set(want.guid, rec);
      if (now - rec.at < VtMacro.LINE_SEEK_EVERY_MS) continue;
      const label = `combat: no line of fire to ${id} (${want.dist.toFixed(0)} m, ${how})`;
      // A bow's arrow flies an arc (lineOfFireBlocked's missile test), not the bolt's straight line the spot search tests: a
      // missile routine only says it.
      const move = stance !== 'missile' && rec.moves < VtMacro.LINE_SEEK_MOVES ? this.api.lineOfFireMove(want.guid) : null;
      if (move) {
        this.lineSeek.set(want.guid, { ...rec, at: now, moves: rec.moves + 1 });
        // A fresh look at the line once there: the refusal's set-aside (blocked) was for where you stood.
        return { label: `${label}: stepping ${move.where} for one (SeekLineOfFire)`, run: async () => {
          // Through the hits (flee): the step is what a monster on you calls for, not a walk to stop for it.
          const r = await this.api.walkTo(move.walk, { ...(move.within !== undefined ? { within: move.within } : {}), timeoutMs: 8000, flee: true });
          this.blocked.delete(want.guid);
          this.lofSeen.delete(want.guid);
          return r;
        } };
      }
      const where = Math.abs(want.dz) >= AgentApi.OTHER_FLOOR_M ? `it is ${Math.abs(want.dz).toFixed(0)} m ${want.dz > 0 ? 'up' : 'down'}, on another floor` : "it hasn't come round the wall";
      // A guard that walked for a line and has none there waits no longer: it goes back.
      if (now - rec.since >= VtMacro.LINE_WAIT_MS || this.guardPost) {
        const way = mayWalk && rec.walks < VtMacro.LINE_WALKS ? this.api.lineWalk(want.guid, VtMacro.LINE_WALK_MAX_M) : null;
        if (way) {
          this.lineSeek.set(want.guid, { ...rec, at: now, walks: rec.walks + 1 });
          return { label: `${label}: ${where}: walking to it by the doorways (about ${Math.round(way.len)} m) for one (SeekLineOfFire)`, run: () => this.walkForLine(want.guid, range, settings) };
        }
        this.lineSeek.set(want.guid, { ...rec, at: now, said: now, rest: now + VtMacro.LINE_REST_MS, restDist: straightDist(want) });
        const no = this.guardPost ? 'the walk by the doorways opened none' : rec.walks ? `${rec.walks} walk${rec.walks === 1 ? '' : 's'} by the doorways opened none` : mayWalk ? 'no doorway way short enough, on this floor or by stairs, leads to it' : 'the routine is not to walk after it (navigation off, a position held, or no doorways here)';
        return { label, note: true, run: async () => ({ ok: true, message: `${where}, and ${no}: left alone (loot, other monsters and the route go on) until a line opens to it (SeekLineOfFire)` }) };
      }
      this.lineSeek.set(want.guid, { ...rec, at: now });
      if (now - rec.said < VtMacro.LINE_SEEK_SAY_MS) continue;
      this.lineSeek.set(want.guid, { ...rec, at: now, said: now });
      const why = stance === 'missile' ? "a wall, the ground or an object stands in your arrows' way"
        : rec.moves >= VtMacro.LINE_SEEK_MOVES ? `${rec.moves} steps for a line opened none`
        : 'a wall or object stands between, and no spot within 3 m of you, nor beside a fellow in view, has an open line';
      return { label, note: true, run: async () => ({ ok: true, message: `${why}: waiting for it to come round the wall (or for a fellow to bring it); your bolts go at it once a line opens (SeekLineOfFire)` }) };
    }
    return null;
  }

  /**
   * SeekLineOfFire for a place, not a monster (AgentApi.boltSpotDead): the last bolts from here did nothing to several
   * monsters close by, or two ended where they were made, so a step away comes before the next bolt, though there are others to fight. With no room for one
   * (or the setting off, or a held position) the count starts again and the fight goes on from here.
   */
  private deadSpotStep(settings: Record<string, string | number | boolean>, stance: Stance, monsters: readonly CombatMonster[], roam: BoltRoam | null): VtStep | null {
    if (stance === 'missile' || this.fightsMelee(stance) || !beyondSetting(settings, 'SeekLineOfFire') || this.staysPut?.()) return null;
    const dead = this.api.boltSpotDead();
    if (!dead || !monsters.length) return null;
    const from = monsters.reduce((a, b) => (b.dist < a.dist ? b : a)).guid;
    const step = this.api.boltStepAside(from, 0, roam);
    const label = dead.born ? `combat: ${dead.n} bolts from here ended where they began` : `combat: the last ${dead.n} bolts from here did nothing to ${dead.targets} monsters`;
    if (!step) { this.api.forgetBoltSpot(); return null; }
    return this.stepAside(label, step, settings, () => this.api.forgetBoltSpot());
  }

  /**
   * The step out of a spot whose bolts do nothing (AgentApi.boltStepAside). With no room for one it is a walk to open floor
   * near by, given up as walkForLine is for what the routine puts first; not for another monster on you (they come with
   * you), nor for a vital already under its mark when it set off.
   */
  private stepAside(label: string, step: BoltStep, settings: Record<string, string | number | boolean>, before?: () => void): VtStep {
    if (!step.place) return { label: `${label}: stepping ${step.where} to try again (SeekLineOfFire)`, run: () => { before?.(); return this.api.walkStepAside(step); } };
    return { label: `${label}, and there is no room to step aside: ${boltPlaceText(step)} (SeekLineOfFire)`, run: () => {
      before?.();
      return this.api.walkStepAside(step, this.walkStop(settings));
    } };
  }
  /** What ends a walk to a place: your hand, a vital newly under its mark, a leader past the leash. */
  private walkStop(settings: Record<string, string | number | boolean>): () => string | null {
    const was = this.belowMark(settings);
    let looked = this.now();
    return () => {
      if (this.held?.()) return 'you took over';
      if (this.now() - looked < 500) return null;
      looked = this.now();
      return (was ? null : this.belowMark(settings)) ?? (this.followLeash?.() ? 'the one you follow is past the leash' : null);
    };
  }
  /** A Follow route's leash for a walk to another place: whom to stay near, and how near (m). */
  stayNear?: () => BoltRoam;
  /**
   * Whether a dead spot with no step aside may be left for another place: no position held; null: not. Navigation off is
   * no reason to stay: a "stand here and fight" routine has it off, and stood 50 s under two monsters (JawnTide 0x011C01E1).
   */
  private roams(): BoltRoam | null {
    return this.staysPut?.() ? null : this.stayNear?.() ?? {};
  }

  /**
   * SeekLineOfFire's walk by the doorways to a monster no line opens to (walkTo's line=true). Through its own blows (one on
   * the floor below claws through it); given up for what the routine puts first: a vital under its mark, another monster
   * on you, a leader past the leash, your own hand on the controls.
   */
  private async walkForLine(guid: number, range: number, settings: Record<string, string | number | boolean>, bound?: () => string | null): Promise<AgentResult> {
    const before = new Set(this.api.attackersOfMe().keys());
    let looked = this.now();
    const r = await this.api.walkTo(guid, {
      within: Math.max(2, Math.min(range, VtMacro.LINE_WALK_WITHIN_M)), line: true, timeoutMs: VtMacro.LINE_WALK_MS, flee: true, dropLeavesFellows: true,
      giveUp: () => {
        if (this.held?.()) return 'you took over';
        const past = bound?.();
        if (past) return past;
        if (this.now() - looked < 500) return null;
        looked = this.now();
        const other = [...this.api.attackersOfMe().keys()].find((g) => g !== guid && !before.has(g));
        const low = this.belowMark(settings);
        return low ?? (other !== undefined ? `#${other.toString(16)} is attacking you` : this.followLeash?.() ? 'the one you follow is past the leash' : null);
      },
    });
    this.blocked.delete(guid);
    this.lofSeen.delete(guid);
    return r;
  }
  private noMagicUntil = 0;

  /**
   * A step into magic mode, VTank's way: wield a caster from the Items tab first, as ACE refuses magic mode
   * without one. Only a listed one: VTank wields nothing else ("Add at least one wand to your profile first").
   * Before 2026-11-17 any carried caster was the fallback, so a looted wand the server refused ("You are not
   * skilled enough to use that.") was asked for at every buff step, taking the main weapon off each time
   * (BUG.vtank-loot-wears-items). If the server still turns magic mode back three times in 15 s, spells are
   * left out for a minute (and said so) instead of asking forever.
   */
  private toMagic(p: RoutineProfile & { vtank: VtankProfileData }, label: string, before?: () => void): VtStep {
    // A wand whose wield was just refused for the packs or gear as they are is not asked for again (AgentApi.equipHeld).
    const inv = this.api.inventory().filter((i) => i.where === 'equipped' || !this.api.equipHeld(i.guid));
    const isCaster = (i: { itemType?: number }) => ((i.itemType ?? 0) & 0x8000) !== 0;
    if (!inv.some((i) => i.where === 'equipped' && isCaster(i))) {
      const wand = inv.find((i) => isCaster(i) && p.vtank.items.some((x) => vtItemIs(x, i)));
      if (wand) return { label: `${label}: wielding ${wand.name} to cast`, run: async () => this.wield(p, wand.guid) };
    }
    return { label, run: async () => {
      before?.();
      const t = this.now();
      this.magicTries = [...this.magicTries.filter((x) => t - x < 15_000), t];
      if (this.magicTries.length > 3) {
        this.noMagicUntil = t + 60_000;
        this.magicTries = [];
        const unlisted = !inv.some((i) => isCaster(i) && p.vtank.items.some((x) => vtItemIs(x, i)));
        return { ok: false, message: `the server keeps refusing magic mode (no wand to cast with?): leaving spells out for a minute${unlisted ? '. Add at least one wand to your profile first: VTank wields only the casters on the Items tab' : ''}` };
      }
      return this.switchMode(p, 'magic');
    } };
  }

  /** VTank's combat-mode gate (modeGate.ts): mode changes, the server's confirmation, and the bugged-state fix. */
  private readonly gate: ModeGate;

  /**
   * Ask for a mode the way VTank's gate does: a drop to peace that has failed DropToPeaceModeRetryCount
   * times wields the first caster on the Items tab instead (that clears a stuck combat state); otherwise
   * the change is asked for and waited on until the server takes it (or the client gives it up).
   */
  private async switchMode(p: RoutineProfile & { vtank: VtankProfileData }, to: CombatModeName): Promise<AgentResult> {
    const current = this.api.self()?.combatMode ?? 'unknown';
    const retries = Number(opt(this.lastSettings, 'DropToPeaceModeRetryCount')) || 0;
    if (this.gate.request(to, current, retries)) {
      const wand = this.api.inventory().find((i) => ((i.itemType ?? 0) & 0x8000) !== 0 && p.vtank.items.some((x) => vtItemIs(x, i)));
      if (!wand) return { ok: false, message: `${BUGGED_COMBAT_STATE} Add at least one wand to your profile first.` };
      const r = await this.wield(p, wand.guid);
      return { ok: r.ok, message: `${BUGGED_COMBAT_STATE} (${wand.name}): ${r.message.split('\n')[0]}` };
    }
    const res = this.api.combatMode(to);
    if (!res.ok) return res;
    for (let w = 0; w < 40; w++) {
      const me = this.api.self();
      if (!this.gate.unconfirmed(me?.combatMode ?? 'unknown', me?.serverMode)) break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    const now = this.api.self()?.combatMode;
    return now === to ? res : { ok: false, message: `${to} mode didn't take (still ${now ?? 'unknown'})` };
  }
  /** The settings of the last decision (the mode gate reads DropToPeaceModeRetryCount). */
  private lastSettings: Record<string, string | number | boolean> = {};

  /** VirindiTank's Peace Mode When Idle, through the mode gate. */
  peaceStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null { return this.api.readScope(() => this.peaceStepRead(p, settings)); }
  private peaceStepRead(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null {
    p = this.resolved(p);
    this.lastSettings = settings;
    const mode = this.api.self()?.combatMode;
    if (!mode || mode === 'peace' || mode === 'unknown') return null;
    return { label: 'idle: peace mode', run: () => this.switchMode(p, 'peace') };
  }

  /** Deaths since the last call of monsters this macro fought (whose kill each was: RoutineEngine.foughtDied). */
  kills(): Array<{ name: string; guid: number; at: number }> {
    const out: Array<{ name: string; guid: number; at: number }> = [];
    for (const e of this.api.eventsSince(this.eventMark)) {
      this.eventMark = Math.max(this.eventMark, e.seq);
      if (e.type !== 'target-died' || e.guid === undefined) continue;
      const f = this.fought.get(e.guid);
      if (f) { out.push({ name: f.name, guid: e.guid, at: e.t }); this.fought.delete(e.guid); }
    }
    for (const [g, f] of this.fought) if (this.now() - f.at > 600_000) this.fought.delete(g);
    return out;
  }

  constructor(private readonly api: AgentApi, private readonly now: () => number, ledger?: ItemBuffLedger) {
    this.fellows = new FellowManager(api, now);
    this.itemTimers = ledger ?? new ItemBuffLedger();
    this.targets = new TargetTracker(now);
    this.gate = new ModeGate(now);
  }

  /** VTank's monster blacklist and ghosts (targetTracker.ts). */
  readonly targets: TargetTracker;
  /** The monster the last combat action went to (VTank's sticky last target; the environment-hit miss goes to it), and whether that was a weapon attack. */
  private lastTarget: number | null = null;
  private lastWasAttack = false;
  /** Blacklist and ghost notices, said as the next step. */
  private notices: string[] = [];
  /** Monsters a melee routine left alone as out of its walking reach (meleeChaseBar), and when it last said so. */
  private chaseSaid = new Map<number, number>();
  /** Monsters whose run-up was stopped as no melee chase: until when they are no target (unless one hits you meanwhile). */
  private chaseBlocked = new Map<number, number>();
  /** A melee chase bar is said again for one monster after this long (ms). */
  static readonly CHASE_SAY_MS = 60_000;
  /** A monster whose chase was stopped is no target for this long (ms), unless it comes back on you. */
  static readonly CHASE_BLOCK_MS = 15_000;
  /** SkipUnreachableMonsters' log line for a monster left alone because the way to it is no melee chase. */
  private noteChaseBar(guid: number, name: string, why: string, stopped: boolean): void {
    const at = this.chaseSaid.get(guid);
    if (at !== undefined && this.now() - at < VtMacro.CHASE_SAY_MS) return;
    this.chaseSaid.set(guid, this.now());
    this.notices.push(`${stopped ? 'stopped running after' : 'not running after'} ${name} #${guid.toString(16)}: ${why} (SkipUnreachableMonsters: a melee routine fights what it can walk to beside you and your fellow; it fights it when it comes back)`);
  }
  /** Weapons and shields already said to have been taken out of your hand for a listed one. */
  private readonly swapSaid = new Set<number>();
  /**
   * The macro's own wield. It wields only what the Items tab lists, as VTank does ("Add at least one wand to your profile
   * first"), so a weapon, caster or shield the player or their agent put in hand and the tab doesn't list goes back to the
   * pack without a word: a mage's better orb was swapped for the old staff that way, and then sold as loot
   * (BUG.sell-all-sells-hand-equipped, 2026-12-25). The swap stands; it is said, once an item.
   */
  private async wield(p: RoutineProfile & { vtank: VtankProfileData }, guid: number): Promise<AgentResult> {
    const own = this.api.inventory().filter((i) => i.where === 'equipped' && (weaponKind(i) !== null || i === wornShield([i])) && !p.vtank.items.some((x) => vtItemIs(x, i)));
    const r = await this.api.equip(guid);
    if (!r.ok || !own.length) return r;
    const now = this.api.inventory();
    const put = now.find((i) => i.guid === guid)?.name ?? 'the listed item';
    for (const i of own) {
      if (this.swapSaid.has(i.guid) || !now.some((x) => x.guid === i.guid && x.where !== 'equipped')) continue;
      this.swapSaid.add(i.guid);
      this.notices.push(`wielded ${put} from the routine's item list over the ${i.name} #${i.guid.toString(16)} you had equipped, which is in your pack now: a routine wields only listed items. To have it use the ${i.name}, add it to the profile's items (vtank.items)`);
    }
    return r;
  }
  /** Buff families already said to have no self version you know (planBuffs' noSelf): said once each. */
  private noSelfNoted = new Set<number>();
  /** [0, 1) random numbers (RandomHelperBuffs' picks, the Random damage type). */
  random: () => number = Math.random;
  /** When RandomHelperBuffs may cast again. */
  private helperUntil = -Infinity;

  /** VTank's BuffedItems: timers for buffs on items (banes, impenetrability, weapon spells), kept per character. */
  readonly itemTimers: ItemBuffLedger;
  /** Worn pieces a confirmed armor-buff cast left out (the server didn't enchant them): not waited on. */
  private armorSkip = new Set<number>();
  /**
   * Whether this server charges spell components, learned from its refusal ("You don't have all the
   * components …") or the client's own pre-check. The client can't read it up front: ACE stores
   * SpellComponentsRequired inverted and never sends true at login (SpellComponentCheck.ts), and a
   * server may switch components off (require_spell_comps). Until then no tier is held back.
   */
  componentsRequired = false;
  /** Components count: a refusal said so, and the server has not said since that it charges none (`@requirecomps off`). */
  private chargesComponents(): boolean { return this.componentsRequired && this.api.componentsSaid() !== false; }
  /** The spells the last list (spells()) left out because the pack can't pay for them. */
  private unpaid: PlanSpell[] = [];
  /** The pack's components as that list was weighed against them. */
  private carried: ReadonlyMap<string, number> = new Map();

  /** Hears what the macro does in place of a spell the pack can't pay for (RoutineEngine: said once a component). */
  onFallback?: (f: SpellFallback) => void;
  /** Whether that was said of this component already (its key), so it is looked for no more. */
  fallbackTold?: (component: string) => boolean;
  /** The components carried at each pass on a server that charges them; empty when it stopped charging. */
  onComponents?: (carried: ReadonlyMap<string, number>) => void;
  /** This pass's fallback, handed on at its end: with no attack to pay for either, the idle line or the danger names it (RoutineEngine.watchComponentsOut). */
  private fallback: SpellFallback | null = null;
  /** What was last looked at and was no fallback, by kind of step: not planned a second time every pass. */
  private noFallback = new Map<string, { key: string; at: number }>();
  /** A component is news again (restocked, or a new run): look at once. */
  lookAgain(): void { this.noFallback.clear(); }
  /** The same choice is looked at again after this long (ms): vitae, a buff worn off or the monster's distance may change it. */
  static readonly FALLBACK_LOOK_MS = 30_000;

  /**
   * Whether the step just planned stands in for a spell the pack can't pay for: `plan` is the same planner asked again
   * with those spells put back, so one passed over for your skill, its range, the monster's resistances or a setting is
   * never named. `use`: the spells this kind of step may take; `chosen`: what tells one choice from the next.
   */
  private lookForFallback(kind: string, chosen: string, use: (s: PlanSpell) => boolean, plan: (short: PlanSpell[]) => { spell: PlanSpell; doing: string } | null): void {
    if (this.fallback || !this.onFallback || !this.unpaid.length) return;
    const short = this.unpaid.filter(use);
    if (!short.length) return;
    const key = `${chosen}|${short.length}|${short.reduce((n, s) => (n * 31 + s.id) | 0, 0)}`;
    const last = this.noFallback.get(kind);
    if (last?.key === key && this.now() - last.at < VtMacro.FALLBACK_LOOK_MS) return;
    const missing = new Map<PlanSpell, Shortage[]>();
    for (const s of short) {
      const m = shortagesOf(this.api.spellComponents(s.id), this.carried);
      if (m.some((x) => !this.fallbackTold?.(componentKey(x.name)))) missing.set(s, m);
    }
    const found = missing.size ? plan([...missing.keys()]) : null;
    const lacks = found && missing.get(found.spell);
    if (found && lacks) this.fallback = { doing: found.doing, wanted: { id: found.spell.id, name: found.spell.name, components: this.api.spellComponents(found.spell.id) }, missing: lacks };
    else this.noFallback.set(kind, { key, at: this.now() });
  }
  /** One entry per cast of a whole round of this profile's buffs, as last planned with everything payable (supplies.ts: fewer components than that is low). */
  buffPass: SupplySpell[] = [];

  /**
   * Every cast the macro makes goes through here: a components refusal teaches the macro that this
   * server charges them, so from then on tiers you can't pay for are left out (VTank BuffCastability).
   */
  private async cast(spellId: number, target: number | 'self'): Promise<AgentResult> {
    // After "You don't have enough Mana to cast this spell." nothing is cast until your mana reaches what the spell
    // should cost you (AgentApi.manaCostOf: Mana Conversion counted) and is above what was refused, or 30 s pass: the server refuses each try,
    // and the macro had sent two a second, then one per mana tick, while an out-of-mana caster stood at a golem
    // (2026-10-11). It waits up to 3 s per call.
    const short = this.manaShort;
    if (short) {
      const mana = () => this.api.self()?.mana.cur ?? 0;
      const need = Math.max(short.mana + 1, this.api.manaCostOf(spellId, target)?.expected ?? 0);
      const waiting = () => mana() < need && this.now() - short.at < 30_000;
      for (let w = 0; w < 15 && waiting(); w++) await new Promise((ok) => setTimeout(ok, 200));
      if (waiting()) return { ok: false, message: `${MANA_WAIT} (${mana()} of ${need}): waiting for it to come back` };
      this.manaShort = null;
    }
    const res = await this.api.cast(spellId, target);
    if (!res.ok && COMPONENTS_MISSING.test(res.message)) this.componentsRequired = true;
    if (!res.ok && NOT_ENOUGH_MANA.test(res.message)) this.manaShort = { mana: this.api.self()?.mana.cur ?? 0, at: this.now() };
    return res;
  }
  /** The last potion, elixir or food the recharge used: which, its vital then, when (and whether its hold was said). */
  private lastDrink: { guid: number; cur: number; at: number; said: boolean } | null = null;
  /** How long a drink whose vital didn't rise is held before the same one is tried again (ms). */
  static readonly RECHARGE_REUSE_MS = 5000;
  /** When UseBreakableTurnTo last turned to each monster (one turn per monster every 3 s). */
  private turnedAt = new Map<number, number>();
  /** The mana a cast was refused at for lack of it ("You don't have enough Mana"), and when. */
  private manaShort: { mana: number; at: number } | null = null;

  /**
   * Why a buff goes on at a lower level than one you know (planBuffs' `stronger`), for the routine's log: VTank casts the
   * best level whose power + SpellDiffExcessThreshold-Buff is within your buffed skill, so under vitae (or without a
   * mastery buff up) a stronger spell you cast by hand is passed over. "It cast Acid Protection Self III after my VI
   * expired" read as a mis-pick (Arcanist, Mountain Keep, 2026-10-18 02:27Z): her Life Magic was under VI's 300 + 5.
   */
  private levelNote(b: { spell: PlanSpell; remaining: number | null; stronger?: { spell: PlanSpell; skill: number; need: number; chance?: number; bar?: number } }): string {
    const st = b.stronger;
    if (!st) return '';
    const v = this.api.vitaeMultiplier();
    const vit = v !== null && v < 1 ? `, with vitae (−${Math.round((1 - v) * 100)}%) on you` : '';
    // What is on you of the family now runs out soon (that is why it is due): this one is surpassed until then, then takes over.
    const on = b.remaining !== null && b.remaining > 0 ? `; what you have on of it now ends in ${Math.round(b.remaining)} s, and this one takes over then` : '';
    // Passed over for its landing chance (BuffMinLandChance), not VTank's threshold: the chance and the bar, as the cast tool says them.
    if (st.chance !== undefined && st.bar !== undefined) {
      return ` (${b.spell.name}: the best you land reliably; ${st.spell.name} is ${Math.round(st.chance * 100)}% to land (your ${st.spell.school} ${st.skill} against its ${st.spell.power}${vit}), under the ${Math.round(st.bar * 100)}% BuffMinLandChance${on})`;
    }
    return ` (${b.spell.name}: the best you land reliably; ${st.spell.name} needs ${st.spell.school} ${st.need} (its ${st.spell.power} + SpellDiffExcessThreshold-Buff ${st.need - st.spell.power}) and yours is ${st.skill}${vit}${on})`;
  }

  /**
   * How much time the buff plan judged was left on what it is about to cast, for the routine's log: on you, or on your
   * gear as reckoned from the casts seen landing (no timer for an item's spells reaches you). "Arcanist fights" recast
   * all seven Banes V 5 minutes after the last round (07:19Z, 2026-10-18), and nothing in its log said it had judged them
   * missing: the page reload had emptied both reckonings.
   */
  private leftNote(b: { spell: PlanSpell; target: string; remaining: number | null }): string {
    const item = b.target === 'armor' ? 'your armor' : b.target === 'weapon' && !b.spell.self ? 'your weapon' : null;
    const partly = this.armorPartly(b);
    if (partly) return ` [judged: not on your ${partly.without.join(', ')}; ${buffTimeText(partly.left)} left on the rest, reckoned from the casts seen]`;
    if (b.remaining === null) return item ? ` [judged: not on ${item}; no cast of it there seen landing]` : ' [judged: not on you]';
    if (b.remaining === Infinity || b.remaining < 0) return '';
    return ` [judged: ${buffTimeText(b.remaining)} left${item ? ` on ${item}, reckoned from the casts seen` : ''}]`;
  }

  /** Seconds left of `spell` on the gear `on`: the macro's own timers (`own`), or a cast seen landing, whichever is longer. */
  private gearLeft(on: ItemRef[], spell: PlanSpell, own: number | null): number | null {
    const seen = on.length ? this.api.gearSpellLeftOn(on.map((i) => i.name), spell.category, spell.power) : null;
    return own === null ? seen : seen === null ? own : Math.max(own, seen);
  }

  /**
   * An armor buff missing on some worn pieces only (one put on since the last round), while most still have it: the pieces
   * without it, and the least left on the others. Null: it is on every piece, or missing on half of them or more.
   */
  private armorPartly(b: { spell: PlanSpell; target: string; remaining: number | null }): { without: string[]; left: number } | null {
    if (b.target !== 'armor' || b.remaining !== null) return null;
    const worn = this.wornVestments();
    const without: string[] = [];
    let left = Infinity;
    for (const w of worn) {
      const on = this.gearLeft([w], b.spell, this.itemTimers.remainingOn(w, b.spell.category, b.spell.power));
      if (on === null) without.push(w.name);
      else left = Math.min(left, on);
    }
    return without.length && without.length * 2 < worn.length ? { without, left } : null;
  }

  /** What is left of a due buff, for whether a fight can hold it (fightPressing): one new piece without a bane is no lapse. */
  private heldLeft(b: { spell: PlanSpell; target: string; remaining: number | null }): number | null {
    return b.remaining ?? this.armorPartly(b)?.left ?? null;
  }

  /** Worn armor and clothing an armor buff cast on yourself goes on (ACE: ItemType Vestements, Armor | Clothing). */
  private wornVestments(): ItemRef[] {
    return this.api.inventory().filter((i) => i.where === 'equipped' && ((i.itemType ?? 0) & 0x6) !== 0 && !this.armorSkip.has(i.guid)).map((i) => ({ guid: i.guid, name: i.name }));
  }

  /**
   * A confirmed item buff goes in the timers: on the weapon it was cast at, or on each worn piece the
   * server named ("You cast Acid Bane on Leather Coat"); a worn piece it didn't name was not enchanted
   * (not enchantable) and is not waited on.
   */
  private noteItemBuff(res: AgentResult, spell: PlanSpell, target: 'weapon' | 'armor', weapon: ItemRef | null): boolean {
    if (!castConfirmed(res, spell.name)) return false;
    if (target === 'weapon') { if (weapon) this.itemTimers.note([weapon], spell); return true; }
    const said = castTargetsNamed(res, spell.name);
    if (!said.length) return true;
    const worn = this.wornVestments();
    const named = new Set(said.flatMap((n) => itemsNamed(n, worn)));
    this.itemTimers.note([...named], spell);
    for (const w of worn) if (!named.has(w)) this.armorSkip.add(w.guid);
    return true;
  }

  /**
   * The server's lines about spells on the gear you wear, whoever cast them, into the item timers:
   * - "You cast S on <worn item>[, refreshing …]": S is on it from then (a hand cast as much as the macro's own);
   * - "…, but it is surpassed by X": X is on it NOW (the server compared the item's own enchantments: ACE
   *   EnchantmentManager.Add), and S is kept under it; X's cast time is unknown, so it is timed from this line as at most
   *   its full duration, and its expiry line ends it;
   * - "The spell X on <item> has expired.": X's record on it goes, and what was kept under it takes over.
   * "Arcanist fights" kept casting Impenetrability V on armor under her hand-cast VI ("but it is surpassed by
   * Impenetrability VI" at 08:04, 08:22 and 08:49Z): the VI was known only from a cast seen landing on this page (the 08:20
   * reload emptied it), never from the server's own word that it was there (Aerbax Haven, 2026-10-18).
   */
  private noteGearLines(): void {
    const table = this.api.spellTableData();
    if (!table) return;
    if (this.spellsByName?.table !== table) {
      const byName = new Map<string, { id: number; category: number; power: number; duration: number }>();
      for (const [id, sp] of table.spells) if (sp.duration && sp.duration > 0 && !byName.has(sp.name.toLowerCase())) byName.set(sp.name.toLowerCase(), { id, category: sp.category, power: sp.power, duration: sp.duration });
      this.spellsByName = { table, byName };
    }
    const byName = this.spellsByName.byName;
    const now = this.now();
    let worn: ItemRef[] | null = null;
    const wornNamed = (n: string): ItemRef[] => {
      worn ??= this.api.inventory().filter((i) => i.where === 'equipped').map((i) => ({ guid: i.guid, name: i.name }));
      return itemsNamed(n, worn);
    };
    for (const e of this.api.eventsSince(this.gearMark)) {
      this.gearMark = Math.max(this.gearMark, e.seq);
      if (e.type !== 'chat') continue;
      const line = plainCastLine(e.text.replace(/^\([a-z]+\) /i, '').trim());
      const ago = Math.max(0, now - e.t);
      const gone = /^The spell (.+?) on (.+?) has expired\.?$/i.exec(line);
      if (gone) { const sp = byName.get(gone[1].toLowerCase()); if (sp) this.itemTimers.dropSpell(gone[2], sp.id); continue; }
      const cast = /^You cast (.+?) on (.+?)(?:, (refreshing|surpassing|but it is surpassed by) (.+?))?\.?$/i.exec(line);
      if (!cast || /^yourself$/i.test(cast[2])) continue;
      const on = wornNamed(cast[2]);
      if (!on.length) continue;
      const sp = byName.get(cast[1].toLowerCase());
      if (sp) this.itemTimers.note(on, sp, ago);
      if (cast[3]?.toLowerCase() === 'but it is surpassed by') {
        const over = byName.get(cast[4].toLowerCase());
        // Only where nothing times it already: a cast of it seen landing is exact, and this is only an upper bound.
        if (over) this.itemTimers.note(on.filter((w) => this.itemTimers.remainingOn(w, over.category, over.power) === null), over, ago);
      }
    }
  }

  private families(): typeof this.fam {
    const t = this.api.spellTableData();
    if (!t) return null;
    if (t !== this.table || !this.fam) {
      this.table = t;
      const skills = this.api.skillList().map((s) => [s.id, s.name] as [number, string]);
      this.fam = { buff: buildBuffFamilies(t, skills), recharge: buildRechargeFamilies(t), combat: buildCombatFamilies(t) };
    }
    return this.fam;
  }

  /**
   * Spells you know, less those that need an Excluded Scarab Type (the Consumables tab: such spells
   * are not cast) and, once the server is known to charge components, those your pack can't pay for:
   * every planner (buffs, debuffs, attacks, recharges) then takes the best tier you can pay for, as
   * VTank's BuffCastability drops to a lower tier.
   */
  private spells(excluded: string[] = []): PlanSpell[] {
    const no = new Set(excluded.map((x) => x.trim().toLowerCase()).filter(Boolean));
    const known = this.api.knownSpellsAll();
    // PERF.routine-plan-per-frame — with no component test (no Excluded Scarab Type, the server not known to charge
    // components) the list depends on the book alone: kept while the agent's known-spell list is the same array. A
    // component test reads the pack and the formulas the server charges, which change with what you carry: built each step.
    const charges = this.chargesComponents();
    const plain = !no.size && !charges;
    this.unpaid = [];
    if (plain && this.spellList?.from === known) { this.onComponents?.(new Map()); return this.spellList.out.slice(); }
    this.carried = charges ? componentCounts(this.api.inventory()) : new Map();
    this.onComponents?.(this.carried);
    const pay = charges ? purseOf(this.carried) : null;
    // The whole book: before 2026-12-08 the first 1,000 spells only (spells('', 1000)), so a high-level book (~1,500) left
    // a third of its spells, whichever came last in it, out of every planner.
    const out = known.flatMap((s) => {
      if (s.category === undefined || s.power === undefined) return [];
      // The formula the server charges, worked out once for both tests.
      const c = no.size || pay ? this.api.spellComponents(s.id) : null;
      if (c && no.size && c.some((x) => no.has(x.toLowerCase()))) return [];
      const row: PlanSpell = {
        id: s.id, name: s.name, school: fullSchoolName(s.school), category: s.category, power: s.power, self: !!s.self, buff: !!s.buff, duration: s.duration ?? 0,
        ...(s.range !== undefined ? { range: s.range } : {}), ...(s.targetType !== undefined ? { targetType: s.targetType } : {}),
      };
      if (c && pay && !pay(c)) { this.unpaid.push(row); return []; }
      return [row];
    });
    this.spellList = plain ? { from: known, out } : null;
    return plain ? out.slice() : out;
  }
  /**
   * The attack this monster would get if the pack could pay for it: the planner's own choice with the left-out spells
   * put back, those short of the fewest kinds first (out of tapers and of a scarab, it is the spell that wants tapers
   * only). Null: no components are the reason. Made once a pass: the book is weighed once for all monsters, and those of
   * one name share the answer, a spell found for the nearer ones and none for the farther (a crowd of 25 with a book of
   * 1,500 cost 550 ms a step without it).
   */
  private unpaidAttacks(base: Omit<CombatInput, 'monsters'>): (m: CombatMonster) => SpellShort | null {
    const have = componentCounts(this.api.inventory());
    // A spell on yourself or a boon attacks nothing.
    const attack = (s: PlanSpell): boolean => !s.self && !s.buff;
    const missing = new Map(this.unpaid.filter(attack).map((s) => [s, shortagesOf(this.api.spellComponents(s.id), have)]));
    // Attack columns only: a debuff left out is not why nothing attacks it.
    const rows = base.rows.map((r) => ({ ...r, on: r.on.filter((c) => c === 'A' || c === 'R' || c === 'S') }));
    const lists = [...new Set([...missing.values()].map((x) => x.length))].sort((a, b) => a - b)
      .map((n) => [...base.spells.filter(attack), ...[...missing].filter(([, x]) => x.length <= n).map(([s]) => s)]);
    const byName = new Map<string, { dist: number; out: SpellShort | null }>();
    return (m) => {
      const known = byName.get(m.name);
      if (known && (known.out ? m.dist <= known.dist : m.dist >= known.dist)) return known.out;
      let out: SpellShort | null = null;
      for (const spells of lists) {
        const c = planCombat({ ...base, rows, stance: 'magic', spells, monsters: [m] });
        const lacks = c?.kind === 'cast' ? missing.get(c.spell) : undefined;
        if (c?.kind === 'cast' && lacks) { out = { spell: c.spell.name, missing: lacks }; break; }
      }
      byName.set(m.name, { dist: m.dist, out });
      return out;
    };
  }

  /** lookForFallback for the attack or debuff planned: the whole crowd is planned again (a ring counts it, a debuff may be another's). */
  private lookForAttackFallback(c: Extract<CombatAction, { kind: 'cast' | 'attack' }>, tm: CombatMonster, base: Omit<CombatInput, 'monsters'>, monsters: CombatMonster[]): void {
    const cast = c.kind === 'cast' ? c.spell : null;
    // The Random damage type: other elements put back would change the roll, so only levels of the one cast are.
    const random = matchMonsterRow(base.rows, tm, { settings: base.settings }).damage === VT_DAMAGE.Random;
    const use = (s: PlanSpell): boolean => !s.self && !s.buff && (!random || s.category === cast?.category);
    this.lookForFallback('attack', `${cast?.id ?? 'weapon'}|${tm.name}`, use, (short) => {
      // A weapon fighter's debuffs need magic mode: asked as if in it, or the answer would only be the switch.
      const input = { ...base, stance: 'magic' as const, spells: [...base.spells, ...short] };
      const debuff = (s: PlanSpell): boolean => s.duration > 0;
      let w = planCombat({ ...input, monsters });
      if (w?.kind === 'cast' && w.target !== c.target && !debuff(w.spell)) w = planCombat({ ...input, monsters: [tm] });
      if (w?.kind !== 'cast') return null;
      const same = cast && (debuff(w.spell) || debuff(cast) ? w.spell.category === cast.category : true);
      return { spell: w.spell, doing: same ? `casting ${cast.name} instead of ${w.spell.name}` : `going without ${w.spell.name}` };
    });
  }

  /** The planners' spell list with no component test, and the agent's known-spell list it was made from (spells()). */
  private spellList: { from: readonly AgentSpell[]; out: PlanSpell[] } | null = null;

  private skills(): PlanSkill[] { return this.api.skillList(); }

  /**
   * Carried items as the planners read them (examined ints / floats / data ids and spells when known).
   * `examine`: names (the Items and Consumables tabs) to examine quietly too, when not filtering by name.
   */
  /**
   * The carried items the Items tab lists (vtItemIs: an entry with an object id is that object only, one without is its
   * name, every carried item of it), what is in hand first: of two same-named casters the one held is the one used, not
   * whichever the inventory order puts first (BUG.vtank-same-name-weapon-swap).
   */
  private tabItems(p: RoutineProfile & { vtank: VtankProfileData }): PlanItem[] {
    const listed = this.items(p.vtank.items.map((x) => x.name)).filter((i) => p.vtank.items.some((x) => vtItemIs(x, i)));
    return [...listed.filter((i) => i.equipped), ...listed.filter((i) => !i.equipped)];
  }

  private items(names?: string[], examine: string[] = []): PlanItem[] {
    const want = names ? new Set(names.map((n) => n.toLowerCase())) : null;
    const look = new Set(examine.map((n) => n.toLowerCase()));
    const ids = this.spellIdsByName();
    // A carried item whose wield the client just refused for a full pack (or a taken slot) is left out until the packs or
    // gear change (AgentApi.equipHeld): the plan goes on with what is in hand rather than asking for it again every step
    // (BUG.autowield-full-pack-spam: the refusal pair ~105 times a minute for 7+ minutes).
    return this.api.inventory().filter((i) => (!want || want.has(i.name.toLowerCase())) && (i.where === 'equipped' || !this.api.equipHeld(i.guid))).map((i) => {
      const d = this.api.itemData(i.guid);
      // Listed items, and carried ammunition and wielded launchers (their AmmoType / DamageType pick the arrows), are examined quietly once.
      // So are wielded melee weapons: their DamageType / AttackType / WeaponType set the power bar (attackPower.ts).
      const wantsData = want || look.has(i.name.toLowerCase()) || /MissileAmmo/.test(i.fits ?? i.slot ?? '') || ((i.itemType ?? 0) & 0x100) !== 0 || (i.where === 'equipped' && ((i.itemType ?? 0) & 0x1) !== 0);
      if (!d && wantsData && !this.asked.has(i.guid)) { this.asked.add(i.guid); void this.api.appraise(i.guid, { quiet: true }); }
      // The examination's spells by id (a weapon's cast-on-strike, a grenade's; itemDebuffs.ts).
      const spells = d?.spells?.length && ids ? d.spells.flatMap((n) => { const id = ids.get(n.toLowerCase()); return id === undefined ? [] : [id]; }) : [];
      // Uses left (Structure 92) as the server last updated them (PublicUpdatePropertyInt after each summon, refill or kit
      // use), over the examination's: an essence examined at 50 charges read 50 forever, so its refill never came and a
      // spent one was tried again and again (2026-11-17).
      const ints = d && i.structure !== undefined && d.int[PropertyInt.Structure] !== i.structure ? { ...d.int, [PropertyInt.Structure]: i.structure } : d?.int;
      return {
        guid: i.guid, name: i.name, ...(i.stack !== undefined ? { stack: i.stack } : {}), ...(d ? { ints, floats: d.float, dids: d.did } : {}), ...(i.where === 'equipped' ? { equipped: true } : {}),
        ...(i.uiEffects ? { uiEffects: i.uiEffects } : {}), ...(i.itemType ? { itemType: i.itemType } : {}), ...(i.fits ? { fits: i.fits } : {}), ...(i.slot ? { slot: i.slot } : {}), ...(i.ammoType ? { ammoType: i.ammoType } : {}),
        ...(spells.length ? { spells } : {}),
      };
    });
  }

  /** Spell ids by lower-case name, from the era's spell table (an examination lists spells by name). */
  private spellIdsByName(): Map<string, number> | null {
    const t = this.api.spellTableData();
    if (!t) return null;
    if (this.idsFor !== t) {
      this.idsFor = t;
      this.idsByName = new Map();
      for (const [id, sp] of t.spells) if (!this.idsByName.has(sp.name.toLowerCase())) this.idsByName.set(sp.name.toLowerCase(), id);
    }
    return this.idsByName;
  }
  private idsFor: unknown = null;
  private idsByName = new Map<string, number>();

  private manaLookAt = -Infinity;
  /** Recharge boost: on until this time (ms) after the macro switched to magic mode to recharge. */
  private boostUntil = -Infinity;
  /** Pea splits sent, by pea guid (the inventory shows the new components a moment later). */
  private splitAt = new Map<number, number>();

  /**
   * VirindiTank's pea splitting at one tier (SpellCompMin-Critical before
   * healing, -Normal after buffing, -Idle when idle): the Splitting Tool used
   * on a pea, as a player does (peaPlan.ts). The same pea is not split again
   * for 5 s, while the server's answer comes back.
   */
  splitStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, tier: SplitTier): VtStep | null {
    if (!p.vtank.consumables.length) return null;
    const t = this.now();
    for (const [g, at] of this.splitAt) if (t - at >= 5_000) this.splitAt.delete(g);
    const inv = this.api.inventory().filter((i) => !this.splitAt.has(i.guid));
    const s = planPeaSplit({ inventory: inv, listed: p.vtank.consumables, settings, tier });
    if (!s) return null;
    this.splitAt.set(s.pea.guid, t);
    return { label: `split peas (${tier}): ${s.why}`, run: async () => this.api.useOn(s.tool.guid, s.pea.guid) };
  }

  /**
   * Recharge boost (RechargeBoostTimeSeconds, RechargeBoostAmount,
   * ClearLevelBoostFlagOnCast): the points a vital may sit above its level and
   * still be recharged, while in magic mode within the boost time of the
   * switch the recharge asked for; 0 otherwise.
   */
  private boostPoints(settings: Record<string, string | number | boolean>, stance: Stance): number {
    if (stance !== 'magic' || this.now() >= this.boostUntil) return 0;
    return Math.max(0, Number(opt(settings, 'RechargeBoostAmount')) || 0);
  }
  /** A spell went out: with ClearLevelBoostFlagOnCast, the boost was for that first cast only. */
  private castSpent(settings: Record<string, string | number | boolean>): void {
    if (opt(settings, 'ClearLevelBoostFlagOnCast') === true) this.boostUntil = -Infinity;
  }

  /**
   * VirindiTank's RefillWornMana (with M. Charges When Off also while the
   * macro is switched off): a worn item below RefillWornMana-Item-ManaPercent
   * of its mana gets a charged mana stone or charge from the Consumables tab
   * used on you, which pours mana into everything you wear (ACE
   * ManaStone.HandleActionUseOnTarget). Worn items' mana is read from their
   * examination (ItemCurMana 107 / ItemMaxMana 108), refreshed every 90 s.
   */
  manaStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null {
    // Off: nothing is read (PERF.routine-standby-upkeep). It reads only the Consumables tab, which resolved() never
    // changes (resolveVtankIds names the Items tab, the monsters' weapons and the Buffs tab), so it isn't resolved.
    if (!(settings.RefillWornMana === true || settings.RefillWornMana === 'true')) return null;
    return this.api.readScope(() => this.manaStepRead(p, settings));
  }
  private manaStepRead(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null {
    const pct = Number(settings['RefillWornMana-Item-ManaPercent']) || 33;
    // A stone used since its last examination may be spent (ACE ManaStone: ItemCurMana goes away, or the
    // stone is destroyed): it waits for a fresh examination, asked for 2 s after the use, once the server has
    // applied it. Stones are always used on you, never on an item (an empty stone used on an item drains it).
    const t = this.now();
    for (const [g, u] of this.usedStones) {
      const d = this.api.itemData(g);
      if (!this.api.carriedRows().some((i) => i.guid === g) || (d && !(sameExam(d, u.data) && (d.int[107] ?? 0) === u.mana))) this.usedStones.delete(g);
      else if (!u.asked && t - u.at >= 2000) { u.asked = true; void this.api.appraise(g, { quiet: true }); }
      else if (u.asked && t - u.at >= 15_000) { u.at = t; u.asked = false; }
    }
    // After a use, the worn items are looked at again (2 s on) before anything else is used.
    if (this.now() - this.manaUsedAt < 4000) return null;
    // Ids and names only: this runs twice a second for every player with the macro off (PERF.routine-steady-cost-crowd:
    // describing the whole pack for it, each item's examination and your skills, was most of the stand-by upkeep).
    const worn = this.api.carriedRows().filter((i) => i.where === 'equipped');
    if (this.now() - this.manaLookAt > 90_000) { this.manaLookAt = this.now(); for (const w of worn) void this.api.appraise(w.guid, { quiet: true }); }
    // "At or below" the percentage (VTank's RefillWornMana-Item-ManaPercent).
    const off = this.spellsOffNote();
    if (off) return off;
    const low = worn.find((w) => { const d = this.api.itemData(w.guid); const cur = d?.int[107]; const max = d?.int[108]; return cur !== undefined && max ? (cur / max) * 100 <= pct : false; });
    if (!low) return null;
    const listed = this.items(p.vtank.consumables).filter((i) => !i.equipped);
    const stone = listed.find((i) => !this.usedStones.has(i.guid) && (i.ints?.[107] ?? 0) > 0);
    if (!stone) {
      // Out of the ones the profile lists: said once until one is carried again (none still being examined, or spent a moment ago).
      if (this.manaOutSaid || !p.vtank.consumables.some((n) => /\bmana (?:stone|charge)/i.test(n)) || this.usedStones.size || listed.some((i) => !i.ints)) return null;
      this.manaOutSaid = true;
      const message = `${low.name} is at or below ${pct}% of its mana, and no charged mana stone or mana charge of the Consumables tab is in your pack: its spells end when it is empty`;
      this.api.routineEvent(`out of mana charges: ${message}`);
      return { label: 'mana', note: true, run: async () => ({ ok: true, message }) };
    }
    this.manaOutSaid = false;
    return { label: `mana: ${low.name} is low, using ${stone.name}`, run: async () => {
      // The worn items' mana will change: look again in 2 s.
      this.manaUsedAt = this.now();
      this.manaLookAt = this.manaUsedAt - 88_000;
      const data = this.api.itemData(stone.guid);
      this.usedStones.set(stone.guid, { at: this.now(), data, mana: data?.int[107] ?? 0, asked: false });
      // On yourself it fills everything worn; the AC1999 server takes one item only (ManaStone.cpp DoUseWithResponse).
      return this.api.useCarried(stone.guid, this.api.stoneOnSelf() ? 'self' : low.guid);
    } };
  }
  /**
   * A worn piece whose own spells are off though it holds mana again: said once in the log. VirindiTank's refill pours and
   * never takes a piece off to put it back on, so nothing is re-worn here; but the server turns the spells on only at a
   * wield, and a refilled piece looked as good as on (BUG.agent-gear-spells-off-unsaid). Ten seconds first: ClassicACE's
   * CustomDM turns them back on itself at its next mana tick.
   */
  private spellsOffNote(): VtStep | null {
    const t = this.now();
    if (t - this.spellsOffLookAt < 3000) return null;
    this.spellsOffLookAt = t;
    const { items, refillWakes } = this.api.gearSpellsOff();
    const due = items.filter((m) => m.mana && m.mana.cur > 0);
    for (const g of [...this.spellsOffSince.keys()]) if (!due.some((m) => m.guid === g)) this.spellsOffSince.delete(g);
    const say: GearSpellsOff[] = [];
    for (const m of due) {
      const s = this.spellsOffSince.get(m.guid) ?? { at: t, said: false };
      if (!s.said && t - s.at >= 10_000) { s.said = true; say.push(m); }
      this.spellsOffSince.set(m.guid, s);
    }
    if (!say.length) return null;
    const message = `the spells of ${say.map((m) => `${m.name}${m.need ? ` (${m.need})` : ''}`).join(', ')} are off though ${say.length > 1 ? 'they hold' : 'it holds'} mana: ${gearOffAdvice(say, refillWakes)}`;
    this.api.routineEvent(message);
    return { label: 'mana', note: true, run: async () => ({ ok: true, message }) };
  }
  private spellsOffLookAt = -Infinity;
  /** Worn pieces off though refilled: since when, and whether the log has it. */
  private spellsOffSince = new Map<number, { at: number; said: boolean }>();
  /** "Out of mana charges" was said, and none has been carried since. */
  private manaOutSaid = false;
  /** When a stone or charge was last used (the worn items' mana is looked at again before the next). */
  private manaUsedAt = -Infinity;
  /** Mana stones used on you, waiting for the examination that says whether they still hold mana. */
  private usedStones = new Map<number, { at: number; data: { at?: number } | null; mana: number; asked: boolean }>();

  /** Pet range (metres): Monster Range, or Custom Pet Range with PetRangeMode 1. */
  static petRange(settings: Record<string, string | number | boolean>): number {
    return Number(settings.PetRangeMode) === 1 ? Number(settings.PetCustomRange) || 5 : num(settings.AttackDistance, vtOption('AttackDistance')!.default as number);
  }

  /**
   * VirindiTank's Summon Pets (facts from MOSS SummonPetRule, PetAutomation): with combat on, Summoning
   * (skill 54) trained and at least Pet Min. Monsters within pet range (counted for summoning: PetDmg not
   * None), the best usable essence on the Items tab for the chosen monster (combatPlan planPet: usable,
   * ranked by element) is used. An essence is one whose examination says Summoning is needed to use it
   * (petRefill.isSummoningEssence: ACE never sends PetClass). Held back while:
   * - the summoning cooldown runs (the essence's SharedCooldown, PropertyInt 280: the client's cooldown
   *   enchantment, or the macro's own clock from its CooldownDuration);
   * - the server hasn't answered the last summon (5 s at most);
   * - a refused summon waits REFUSED_RETRY_MS before it is tried again; one refused for its Summoning Mastery
   *   ("You must be a Naturalist to use the …": ACE sends no essence's mastery, so this is the only word of
   *   it) is left out until your mastery changes, and the next essence is tried;
   * - there is no room 3 m ahead for the pet to appear (the client's collision sweep; can't tell = room). The History
   *   says so once, naming what is in the way, each time the room is lost (petRoomHeld; before 2026-12-10 it held in
   *   silence: webac#38).
   * A summon that works has no reply line (ACE PetDevice.ActOnUse: the charges and the cooldown change), so
   * it is used as a routine uses a carried item and the fight goes on, not ac_use's 10 s wait for a reply.
   * When nothing can be summoned with a fight in pet range, the History says why once (petSilence).
   * Before 2026-10-11 a summon simply waited 45 s, whatever the server said. Summoning exists only where
   * the era's skill table has it: an era without essences has no device, and the window hides the controls.
   */
  private petStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, base: Omit<CombatInput, 'monsters'>, monsters: CombatMonster[]): VtStep | null {
    if (!(settings.SummonPets === true || settings.SummonPets === 'true')) return null;
    const t = this.now();
    if (t < this.petRetryAt) return null;
    const summoning = base.skills.find((k) => k.id === SUMMONING_SKILL);
    if (!summoning || summoning.training === 'untrained') return null;
    const range = VtMacro.petRange(settings);
    const mastery = this.api.charInt(PropertyInt.SummoningMastery);
    if (mastery !== this.petMasteryOf) { this.petMasteryOf = mastery; this.petWrongMastery.clear(); }
    const listed = this.tabItems(p).filter(isSummoningEssence);
    if (listed.length) this.petSaid.delete('none');
    const devices = listed.filter((d) => !this.petWrongMastery.has(d.name.toLowerCase()));
    // The cooldown every essence shares.
    for (const d of devices) {
      const cd = itemCooldown(d);
      if (cd && (this.api.cooldownRemaining(cd.id) > 0 || (this.cooldownUntil.get(cd.id) ?? 0) > t)) return null;
    }
    const me = this.api.self();
    const minMonsters = Math.max(1, Number(settings.PetMonsterDensity) || 1);
    const who = { ...(me ? { level: me.level } : {}), ...(mastery !== undefined ? { mastery } : {}) };
    const pet = planPet({ ...base, monsters }, { range, minMonsters, devices, ...who });
    if (!pet) return this.petSilence(p, base, monsters, listed, { range, minMonsters, ...who });
    const room = this.api.roomAheadInfo(VtMacro.PET_ROOM_M);
    if (room && !room.room) return this.petRoomHeld(room, pet.device.name);
    this.petRoomSaid = null;
    return { label: `pet: ${pet.why}`, run: async () => {
      // Held until the server answers; a refusal waits REFUSED_RETRY_MS, a summon its cooldown.
      this.petRetryAt = this.now() + 5_000;
      const since = this.api.currentSeq();
      const res = await this.api.useCarried(pet.device.guid);
      // The client couldn't send it: the same a moment later, so it waits as a refused buff item does (BUG.autowield-full-pack-spam sweep).
      if (!res.ok) { this.petRetryAt = this.now() + VtMacro.REFUSED_RETRY_MS; this.onPet?.('not_sent'); return res; }
      // ACE answers a refusal with a line before its UseDone; a summon with the cooldown enchantment and the charge update.
      const cd = itemCooldown(pet.device);
      const left = pet.device.ints?.[PropertyInt.Structure];
      let refusal: ReturnType<typeof petRefusal> = null;
      // The server's own sign of a summon (the cooldown enchantment or a charge gone) seen in time, for the telemetry.
      let answered = false;
      for (let w = 0; w < VtMacro.PET_ANSWER_POLLS; w++) {
        refusal = petRefusal(this.api.eventsSince(since).flatMap((e) => (e.type === 'chat' || e.type === 'use-failed' ? [e.text.replace(/^\(\w+\) /, '')] : [])), pet.device.name);
        if (refusal) break;
        if (cd && this.api.cooldownRemaining(cd.id) > 0) { answered = true; break; }
        const now = this.api.inventory().find((i) => i.guid === pet.device.guid)?.structure;
        if (left !== undefined && now !== undefined && now < left) { answered = true; break; }
        await new Promise((ok) => setTimeout(ok, 100));
      }
      if (refusal?.mastery) {
        // Never this essence again while your mastery is what it is; the next listed one at once.
        this.petWrongMastery.set(pet.device.name.toLowerCase(), refusal.mastery);
        this.petRetryAt = this.now();
        this.onPet?.('mastery');
        return { ok: false, message: `${res.message}\n  ${refusal.line}: ${pet.device.name} needs a ${refusal.mastery} (your Summoning Mastery isn't), so it is left out from now on` };
      }
      if (refusal) {
        this.petRetryAt = this.now() + VtMacro.REFUSED_RETRY_MS;
        this.onPet?.('refused');
        return { ok: false, message: `${res.message}\n  the server refused it: ${refusal.line} (tried again in ${VtMacro.REFUSED_RETRY_MS / 1000} s)` };
      }
      if (cd) this.cooldownUntil.set(cd.id, this.now() + cd.seconds * 1000);
      this.petRetryAt = this.now();
      this.onPet?.(answered ? 'summoned' : 'no_answer');
      return res;
    } };
  }
  /** VirindiTank's room check before a summon (m ahead of you: the pet appears there; ACE Pet.Init places it in front of you). */
  static readonly PET_ROOM_M = 3;
  /** What took the room for a pet when the History last said so (null: there was room at the last look). */
  private petRoomSaid: string | null = null;
  /** Summon Pets summoned, or wrote why it didn't (RoutineEngine counts them for the session's telemetry: PET_EVENTS). */
  onPet?: (event: PetEvent) => void;

  /**
   * No room ahead for the pet: the History says what is in the way, once each time the room is lost or the thing in
   * the way changes (webac#38: a summon held this way said nothing, for as long as you faced the wall). Nothing is
   * turned or moved for it: the next summon goes out when the fight has you facing open floor.
   */
  private petRoomHeld(room: { blocker?: string; object?: boolean; at?: number }, device: string): VtStep | null {
    const what = room.blocker ?? 'something';
    if (this.petRoomSaid === what) return null;
    this.petRoomSaid = what;
    this.onPet?.(room.object ? 'room_object' : 'room_wall');
    const where = room.at !== undefined ? ` about ${room.at} m ahead of you` : ' ahead of you';
    const message = `${device} waits: ${what}${where} leaves no room for the pet (VTank wants ${VtMacro.PET_ROOM_M} m clear in front of you, where it appears); it is summoned once you face open floor`;
    return { label: 'Summon Pets: no room ahead for the pet', run: async () => ({ ok: true, message }) };
  }
  /** How many 100 ms looks a summon takes for the server's answer before going on (a refusal comes with the UseDone). */
  static readonly PET_ANSWER_POLLS = 10;
  /** How long a refused summon, refill, dispel item or buff item waits before it is asked again (ms). */
  static readonly REFUSED_RETRY_MS = 30_000;
  /** How long a caster whose debuff use didn't go on (a resist, no answer) waits before it is used again (ms). */
  static readonly ITEM_DEBUFF_MISS_MS = 10_000;
  /** When Summon Pets may try again (the server's answer to the last summon, a refusal's REFUSED_RETRY_MS). */
  private petRetryAt = -Infinity;
  /** Essences (lower-case name) the server refused for their Summoning Mastery, with the mastery it named. */
  private petWrongMastery = new Map<string, string>();
  /** The Summoning Mastery those refusals were for (a new mastery clears them). */
  private petMasteryOf: number | undefined = undefined;
  /** Summon Pets' "why nothing" lines already said (each once, until the reason changes). */
  private petSaid = new Set<string>();
  /** Carried essences not on the Items tab, examined quietly for the "add it" line: when asked. */
  private petLookAt = new Map<number, number>();

  /**
   * Why Summon Pets does nothing with a fight in pet range, said once in the History (a player with an
   * essence in the pack and Summon Pets on saw nothing happen and no reason): no summoning essence on the
   * Items tab (VTank summons only listed pets, and its generated profile lists those carried when it is
   * made: an essence got later must be added), naming the carried ones; or every listed one unusable, with
   * each one's reason (skill, level, charges, mastery). Null when there is nothing (new) to say.
   */
  private petSilence(p: RoutineProfile & { vtank: VtankProfileData }, base: Omit<CombatInput, 'monsters'>, monsters: CombatMonster[], listed: PlanItem[], o: { range: number; minMonsters: number; level?: number; mastery?: number }): VtStep | null {
    // Only with a fight that would want a pet: planPet with a stand-in essence anyone may use.
    const probe: PlanItem = { guid: 0, name: '(any essence)', ints: {} };
    if (!planPet({ ...base, monsters }, { ...o, devices: [probe] })) return null;
    const t = this.now();
    if (!listed.length) {
      if (this.petSaid.has('none')) return null;
      const tab = new Set(p.vtank.items.map((x) => x.name.toLowerCase()));
      const inv = this.api.inventory();
      // Listed by name but not examined yet: wait for that before calling the tab empty.
      if (inv.some((i) => tab.has(i.name.toLowerCase()) && !this.api.itemData(i.guid))) return null;
      // Carried essences not on the tab: examined quietly (once) so the line can name them.
      const waiting = inv.filter((i) => !tab.has(i.name.toLowerCase()) && /essence/i.test(i.name) && !this.api.itemData(i.guid));
      for (const i of waiting) if (!this.petLookAt.has(i.guid)) { this.petLookAt.set(i.guid, t); void this.api.appraise(i.guid, { quiet: true }); }
      if (waiting.some((i) => t - (this.petLookAt.get(i.guid) ?? t) < 3000)) return null;
      const carried = [...new Set(inv.filter((i) => !tab.has(i.name.toLowerCase()) && isSummoningEssence({ ints: this.api.itemData(i.guid)?.int })).map((i) => i.name))];
      this.petSaid.add('none');
      this.onPet?.('none_listed');
      const message = carried.length
        ? `you carry ${carried.join(', ')}: add ${carried.length > 1 ? 'one' : 'it'} with Add on the Items tab (VTank summons only the pets listed there; choosing [Default] on the Profiles tab again lists the essences you carry)`
        : 'nothing to summon with (VTank summons only the pets listed on the Items tab)';
      return { label: 'Summon Pets: no summoning essence on the Items tab', run: async () => ({ ok: true, message }) };
    }
    const why = listed.map((d) => {
      const m = this.petWrongMastery.get(d.name.toLowerCase());
      return m ? `${d.name} needs a ${m}` : petUnusable(d, base.skills, o.level, o.mastery);
    });
    if (why.some((w) => !w)) return null;
    const key = `unusable:${why.join('|')}`;
    if (this.petSaid.has(key)) return null;
    this.petSaid.add(key);
    this.onPet?.('unusable');
    // A spent essence with nothing to refill it: say what is missing (refillStep tops it up when a spirit is carried).
    const spent = why.some((w) => !!w?.endsWith('has no charges left'));
    const noRefill = spent && !this.api.inventory().some((i) => i.name.toLowerCase() === ENCAPSULATED_SPIRIT.toLowerCase()) ? `; you carry no ${ENCAPSULATED_SPIRIT} to refill it` : '';
    return { label: 'Summon Pets: no essence on the Items tab you can use', run: async () => ({ ok: true, message: why.join('; ') + noRefill }) };
  }

  /**
   * VirindiTank's pet refills (petRefill.ts): an Items-tab essence down to `option`'s charge count is
   * topped up with an Encapsulated Spirit in peace mode. A refused refill waits REFUSED_RETRY_MS.
   */
  private refillStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, stance: Stance, option: 'PetRefillCount-Normal' | 'PetRefillCount-Idle'): VtStep | null {
    if (!p.vtank.items.length || this.now() < this.refillRetryAt) return null;
    const devices = this.tabItems(p).filter(isSummoningEssence);
    if (!devices.length) return null;
    const r = planPetRefill(devices, this.items(), Number(opt(settings, option)) || 0);
    if (!r) return null;
    if (stance !== 'peace') return { label: `pet refill: ${r.why}: switching to peace mode`, run: () => this.switchMode(p, 'peace') };
    return { label: `pet refill: ${r.why}`, run: async () => {
      const res = this.api.useOn(r.spirit.guid, r.device.guid);
      // The essence's charges change on the server's answer: look again shortly, and after a refusal wait 1 s.
      this.refillRetryAt = this.now() + (res.ok ? 2_000 : VtMacro.REFUSED_RETRY_MS);
      this.asked.delete(r.device.guid);
      setTimeout(() => void this.api.appraise(r.device.guid, { quiet: true }), 1_500);
      return res;
    } };
  }
  private refillRetryAt = -Infinity;
  /** VirindiTank's Auto Fellow Mgmt (its Fellowship Commands; fellowManager.ts). */
  readonly fellows: FellowManager;
  private fellowStep(settings: Record<string, string | number | boolean>): VtStep | null {
    return this.fellows.step(settings.AutoFellowManagement === true || settings.AutoFellowManagement === 'true');
  }

  /**
   * VirindiTank's Use Dispel Items / Cast Dispel Self: "when a level 7 vuln is
   * present on your character". A vuln is an elemental Vulnerability family
   * (the combat planner's, from the era's table); its level is its power's
   * rank in the family. Cast Dispel Self casts the best self dispel of Life
   * Magic you know (spells whose description dispels negative Life Magic);
   * Use Dispel Items uses a carried item whose spell is such a dispel.
   */
  private dispelStep(fam: NonNullable<typeof this.fam>, settings: Record<string, string | number | boolean>, spells: PlanSpell[], skills: PlanSkill[]): VtStep | null {
    const useItems = settings.UseDispelItems === true || settings.UseDispelItems === 'true';
    const castSelf = settings.CastDispelSelf === true || settings.CastDispelSelf === 'true';
    if (!useItems && !castSelf) return null;
    const t = this.api.spellTableData();
    if (!t) return null;
    const vulnCats = new Map<number, number[]>();
    for (const f of Object.values(fam.combat.vuln)) {
      if (!f) continue;
      vulnCats.set(f.category, [...new Set([...f.ids].map((id) => t.spells.get(id)?.power ?? 0))].sort((a, b) => a - b));
    }
    const bad = this.api.activeSpellsNow().find((e) => e.category !== undefined && e.power !== undefined && vulnCats.has(e.category) && vulnCats.get(e.category)!.indexOf(e.power) >= 6);
    if (!bad) return null;
    const isDispel = isLifeDispel;
    if (castSelf) {
      const life = skills.find((s) => /^life magic$/i.test(s.name));
      const th = Number(settings['SpellDiffExcessThreshold-Hunt']) || 25;
      const best = spells.filter((s) => s.self && isDispel(t.spells.get(s.id)?.desc ?? '') && (!life || s.power + th <= life.buffed)).sort((a, b) => b.power - a.power)[0];
      if (best) return { label: `dispel: ${bad.name} on you`, run: () => this.cast(best.id, 'self') };
    }
    if (useItems) {
      for (const i of this.api.inventory()) {
        // A ring, a wand or a coat whose own spell is a dispel would be put on by a Use (useWouldPutOn), not used.
        if (i.where === 'equipped' || useWouldPutOn(i.itemType)) continue;
        const d = this.api.itemData(i.guid);
        if (!d) { if (/gem|food|potion|misc/i.test(i.type ?? '') && !this.asked.has(i.guid)) { this.asked.add(i.guid); void this.api.appraise(i.guid, { quiet: true }); } continue; }
        const sid = d.did?.[28];
        // The buff items' hold (itemHeld): a refused use (mana, Arcane Lore, a wield it needs) waits 30 s, not the next
        // step; every 500 ms before (BUG.autowield-full-pack-spam sweep). Another dispel item is tried meanwhile.
        if ((this.itemHeld.get(`i${i.guid}`) ?? 0) > this.now()) continue;
        if (sid && isDispel(t.spells.get(sid)?.desc ?? '')) return { label: `dispel: ${bad.name} on you, using ${i.name}`, run: async () => {
          const res = await this.api.useCarried(i.guid, 'self');
          this.itemHeld.set(`i${i.guid}`, this.now() + (res.ok ? 5_000 : VtMacro.REFUSED_RETRY_MS));
          return res;
        } };
      }
    }
    return null;
  }

  /** The routine's "the player took over" (RoutineEngine.handOver): a long wait inside a step ends when it holds. */
  held?: () => boolean;
  /** The floor hurts where you stand and the run is about to step off it (RoutineEngine.hazardDue): a wait here ends. */
  floorHurts: (() => boolean) | null = null;
  /**
   * Told of each of your own buffs the macro landed (a confirmed cast, or an item buff the server named), for the
   * routine's "rebuffs" count: before 2026-10-18 only a rules profile's buff sets counted, so "Arcanist fights" said
   * "0 rebuffs" for an hour of the macro's own rebuffing.
   */
  rebuffed?: () => void;

  /** Fighting hand to hand: not in magic or missile mode, and no caster or launcher in hand (SkipUnreachableMonsters). */
  private fightsMelee(stance: Stance): boolean {
    if (stance === 'magic' || stance === 'missile') return false;
    const w = wieldedWeapon(this.api.inventory());
    return !w || w.kind === 'melee';
  }

  /** The routine's pick by hand (RoutineEngine.pickedTarget): the monster the player last attacked or cast at. */
  picked?: () => number | null;
  /**
   * Beyond VTank (FollowLeash, beyondVtank.ts): the Follow route's leader when they are past the leash (Follow distance +
   * FollowLeash metres), else null (RoutineEngine.followLeashNow). Past it, buffs and fights wait for the Follow to bring
   * you back unless something is hitting you; recharging still comes first.
   */
  followLeash?: () => { who: string; dist: number | null; limit: number } | null;

  /** OnlyEngaged: monsters coming at or on a fellow in view, and the player's pick (yours are read off the observation). */
  private engaged(): Set<number> {
    const out = new Set<number>();
    for (const f of this.api.fellowsNear()) for (const c of this.api.comingAt(f.guid)) out.add(c.guid);
    const pick = this.picked?.();
    if (pick !== null && pick !== undefined) out.add(pick);
    return out;
  }

  /**
   * Of these monsters, those the macro would attack were it not busy: hitting or casting at you, or on a fellow, not set
   * aside, their Monsters row with an attack column (a healer's or a debuffer's rows have none). None while the components
   * for every attack are out: that has its own warning. `row`: the first one's row, for the notice.
   */
  wantsAttack<T extends { guid: number; name: string; dist: number; dz?: number; relBearing: number; attackingYou?: number; castingAtYou?: unknown }>(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, monsters: readonly T[]): { on: T[]; onFellow: T[]; row: string } {
    if (this.shortOfAttacks) return { on: [], onFellow: [], row: '' };
    const rowOf = (o: T) => matchMonsterRow(p.vtank.monsters, o, { settings });
    const wants = monsters.filter((o) => !this.setAside(o.guid) && rowOf(o).on.some((c) => c === 'A' || c === 'R' || c === 'S'));
    const on = wants.filter((o) => !!o.attackingYou || !!o.castingAtYou);
    const fellows = on.length || !wants.length ? new Set<number>() : this.monstersOnFellows();
    const onFellow = wants.filter((o) => fellows.has(o.guid));
    const first = on[0] ?? onFellow[0];
    return { on, onFellow, row: first ? rowOf(first).name : '' };
  }

  /** Monsters on a fellow in view: within reach of them by the fellows line's rule (AgentApi.comingAt), ProtectFellows. */
  private monstersOnFellows(): Set<number> {
    const out = new Set<number>();
    for (const f of this.api.fellowsNear()) for (const c of this.api.comingAt(f.guid)) if (c.on) out.add(c.guid);
    return out;
  }

  /** Health or stamina under its Recharge-Norm mark (Heal at / Restam at), or null: what a swing's wait gives way to. */
  private belowMark(settings: Record<string, string | number | boolean>): string | null {
    const me = this.api.self();
    if (!me) return null;
    for (const [v, k] of [['health', 'HitP'], ['stamina', 'Stam']] as const) {
      const x = me[v];
      if (x.max > 0 && (x.cur / x.max) * 100 < Number(opt(settings, `Recharge-Norm-${k}`))) return `${v} under Recharge-Norm-${k}`;
    }
    return null;
  }

  /** What the macro should do now, or null. `range`: Monster Range (metres). */
  /** The routine's hold-position (beyond VTank, Jake 2026-10-12): a monster this refuses is no target. */
  allowTarget?: (o: { guid: number; dist: number; bearing: number }) => boolean;

  /**
   * BuffSelfNormal alone: a buff under RebuffTimeRemainingSeconds (or a Force Buff round), and nothing else of the rule
   * list: no fight, no recharge, no crafting, no idle top-off. For while your own walk or follow holds the routine
   * (RoutineEngine.buffWhileYouWalk). `combat`: the routine fights, so a fight on you holds the rebuff (fightHold).
   */
  buffDueStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, combat = false): VtStep | null { return this.api.readScope(() => this.buffDueStepRead(p, settings, combat)); }
  private buffDueStepRead(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, combat: boolean): VtStep | null {
    p = this.resolved(p);
    const fam = this.families();
    if (!fam) return null;
    const me = this.api.self();
    if (!me || me.dead) return null;
    this.lastSettings = settings;
    this.itemTimers.bind({ guid: me.guid, name: me.name });
    this.itemTimers.expire();
    this.noteGearLines();
    const stance: Stance = me.combatMode === 'unknown' ? 'peace' : me.combatMode;
    const spells = this.now() < this.noMagicUntil ? [] : this.spells(p.vtank.excludedScarabs);
    this.pressed = true;
    const step = this.buffStep(p, settings, { buffing: true, idle: false }, fam, spells, this.skills(), me.level, stance, false);
    if (!step) return null;
    // FightBeforeBuffs holds here too: a walk into four Burun stopped for a bane every 4 s while they hit (JawnTide,
    // 2026-12-28 21:59:22Z). Your walk goes on; the fight, when the routine has it back, comes first.
    const range = num(settings.AttackDistance, vtOption('AttackDistance')!.default as number);
    const near = this.api.look({ radius: range, max: 40 }).nearby.filter((o) => o.kind === 'monster' && !o.dying && inMonsterRange(o, range));
    const held = this.fightHold(step, settings, combat, near);
    return held ? held() : step;
  }

  /** `boostedNav`: Boost Nav. Priority puts the route here, under the rules VTank keeps above it (recharge … the fellowship) and over Attack. */
  decide(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, ctx: { combat: boolean; buffing: boolean; idle: boolean; boostedNav?: boolean }): VtStep | null {
    this.fallback = null;
    const step = this.api.readScope(() => this.decideRead(p, settings, ctx));
    // Only a fight runs the HP tracker's clock (TargetTracker.doing); a line for the log says nothing either way.
    if (step && !step.note) this.targets.doing(/^(?:combat\b|pet: |Summon Pets)/.test(step.label));
    if (this.fallback && !this.shortOfAttacks) this.onFallback?.(this.fallback);
    return step;
  }
  private decideRead(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, ctx: { combat: boolean; buffing: boolean; idle: boolean; boostedNav?: boolean }): VtStep | null {
    p = this.resolved(p);
    this.unplanned.clear();
    this.passWhy = null;
    const fam = this.families();
    const range = num(settings.AttackDistance, vtOption('AttackDistance')!.default as number);
    const petRange = VtMacro.petRange(settings);
    const snap = this.api.look({ radius: Math.max(range, petRange, 60), max: 40 });
    const me = snap.me;
    if (!me) return null;
    // Death strips item enchantments (VTank's death handler clears its item timers too).
    if (me.dead) { this.itemTimers.clear(); this.targets.clear(); this.gate.reset(); this.lastTarget = null; return null; }
    this.lastSettings = settings;
    this.itemTimers.bind({ guid: me.guid, name: me.name });
    this.itemTimers.expire();
    this.noteGearLines();
    // Auto Fellow Mgmt needs no spell data: before the spell table is loaded it is all there is to do.
    if (!fam) { this.passWhy = `${VtMacro.NO_ATTACK}: the spell table is not loaded`; return this.fellowStep(settings); }
    // UtilityBelt cast sharing: debuffs your other clients landed count as cast here (ubNet.ts).
    const net = activeUbNet();
    if (net) this.takeSharedCasts(net);
    const stance: Stance = me.combatMode === 'unknown' ? 'peace' : me.combatMode;
    // Magic mode refused (no wand): spells are left out for a while (toMagic).
    this.unpaid = [];
    const spells = this.now() < this.noMagicUntil ? [] : this.spells(p.vtank.excludedScarabs);
    const skills = this.skills();
    this.noteFights(settings);
    // Blacklisted monsters and ghosts are no targets (targetTracker.ts).
    const ts = trackerSettings(settings);
    const seen = snap.nearby.filter((o) => o.kind === 'monster' && !o.dying);
    this.notices.push(...this.targets.observe(seen.map((o) => ({
      guid: o.guid, name: o.name, ...(o.health !== undefined ? { health: o.health } : {}), onYou: !!o.attackingYou || !!o.castingAtYou,
      at: { x: me.pos.x + o.dist * Math.sin((o.bearing * Math.PI) / 180), y: me.pos.y + o.dist * Math.cos((o.bearing * Math.PI) / 180) },
    })), ts, me.pos));
    for (const [g, b] of this.blocked) {
      const o = b.dist !== undefined ? seen.find((x) => x.guid === g) : undefined;
      if (b.until <= this.now() || (o && straightDist(o) < b.dist! - 1)) this.blocked.delete(g);
    }
    const ghost = this.targets.checkHp((name) => (this.monsterFacts?.(name)?.maxHealth ?? 0) > 0, ts, (g) => this.unhitWhy(g, seen, me.indoors, range));
    if (ghost) this.notices.push(ghost);
    if (this.notices.length) {
      const said = this.notices.splice(0);
      return { label: 'combat', note: true, run: async () => ({ ok: true, message: said.join('; ') }) };
    }
    for (const g of this.magicImmune) if (!seen.some((o) => o.guid === g)) this.magicImmune.delete(g);
    // UseProjectileAwareness: each monster within Monster Range gets the client's line-of-fire test (a bolt or an
    // arrow at it would hit a wall, the ground or an object first); the planner then fights another (combatPlan).
    const aware = opt(settings, 'UseProjectileAwareness') === true;
    // Beyond VTank (beyondVtank.ts): a melee fighter leaves alone what it can't walk to, and ProtectFellows fights what is on a fellow first.
    const skipUnreachable = beyondSetting(settings, 'SkipUnreachableMonsters') && this.fightsMelee(stance);
    const onFellow = beyondSetting(settings, 'ProtectFellows') ? this.monstersOnFellows() : new Set<number>();
    const guardRange = Math.max(range, beyondSetting(settings, 'ProtectFellowsDistance'));
    // A stuck chaser indoors that the doorway route reaches (AgentApi.walkReaches) is the walk's to judge (chaseBarred
    // below: the long way round, another storey, a fellow left behind): one a walk reaches is one your sword reaches, as
    // the routine's own far attack walks there (AgentApi.attack's run-up, as ac_attack far=true does by hand). "Bulwark
    // fights" left every mummy stuck behind a wall alone, and Bulwark fetched each by hand with far=true (Sand Shallow,
    // 2026-10-19). With no route, or none known (one room; out on the landscape), a stuck chase is still skipped.
    const unreachable = (o: (typeof seen)[number]): boolean => skipUnreachable && ((!!o.comingAtYouStuck && !(me.indoors && this.api.walkReaches(o.guid) === true)) || (me.indoors && Math.abs(o.dz) >= AgentApi.OTHER_FLOOR_M));
    // Indoors, a monster a melee routine would chase the long way round, a storey off by the way there, or away from its
    // fellow (AgentApi.meleeChaseBar) is no target either; the one you picked by hand is yours to go after.
    const picked = this.picked?.() ?? null;
    const chaseBarred = (o: (typeof seen)[number]): boolean => {
      if (!skipUnreachable || !me.indoors || o.guid === picked || !inMonsterRange(o, Math.max(range, guardRange))) return false;
      const why = this.api.meleeChaseBar(o.guid);
      if (why) this.noteChaseBar(o.guid, o.name, why, false);
      return !!why;
    };
    // OnlyEngaged: the pulls are the player's; the macro fights what is on you or a fellow, coming at either, or picked by hand.
    const engaged = beyondSetting(settings, 'OnlyEngaged') ? this.engaged() : null;
    const flies = !this.fightsMelee(stance);
    const seeks = beyondSetting(settings, 'SeekLineOfFire');
    const onAnyFellow = seen.length ? this.monstersOnFellows() : new Set<number>();
    /** After you or a fellow: one SeekLineOfFire waits for a line to (seekLineStep). */
    const threat = (o: (typeof seen)[number]): boolean => !!o.attackingYou || !!o.comingAtYou || onAnyFellow.has(o.guid);
    const left = (until: number): string => `${Math.max(1, Math.ceil((until - this.now()) / 1000))} s more`;
    // What keeps a monster from the planner, in words; null: it is the planner's. One list, so the engine's "nothing to do
    // about it" (setAside) and the idle warning never disagree with what was planned.
    const leftOut = (o: (typeof seen)[number]): string | null => {
      const b = this.blocked.get(o.guid);
      if (b) {
        return b.why === 'line' ? `your last cast at it was refused for no line of fire: left alone for ${left(b.until)}`
          : b.why === 'range' ? `your spell doesn't reach it: left alone for ${left(b.until)}, or until it is nearer`
          : `the attack on it was refused${b.said ? ` (${b.said})` : ''}: left alone for ${left(b.until)}`;
      }
      const tracked = this.targets.why(o.guid);
      if (tracked) return tracked;
      if (matchMonsterRow(p.vtank.monsters, o, { settings }).priority < 0) return 'its Monsters tab row says to leave it alone (priority -1)';
      if (!(this.allowTarget?.(o) ?? true)) return 'it is outside the held position, or a server switch is waited for';
      if (unreachable(o)) return 'you can\'t walk to it (SkipUnreachableMonsters)';
      // Not into an acid pool after it (agent/hazards.ts): fought when it comes out, unless you picked it by hand.
      const pool = !flies && o.guid !== picked ? this.api.hazardBar(o.guid) : null;
      if (pool) return pool;
      if (engaged && !engaged.has(o.guid) && !o.attackingYou && !o.comingAtYou) return 'it is after nobody (OnlyEngaged)';
      const chase = this.chaseBlocked.get(o.guid) ?? 0;
      if (chase > this.now() && !o.attackingYou) return `the attack on it was given up: left alone for ${left(chase)}`;
      if (chaseBarred(o)) return 'the way to it is no melee chase (SkipUnreachableMonsters)';
      return null;
    };
    const near: CombatMonster[] = seen.filter((o) => {
      const why = leftOut(o);
      // A line refused to one after you is waited for (seekLineStep), not given up on.
      if (why) { this.unplanned.set(o.guid, { why, aside: !(this.blocked.get(o.guid)?.why === 'line' && flies && seeks && threat(o)) }); return false; }
      // A bolt refused at it (the last two did nothing) is a blocked flight to the planner: another monster, a ring, a drain.
      // With UseProjectileAwareness off the planner tests no flight, so it is left out, as one refused for a wall is.
      return aware || !this.boltRefused(o.guid, stance);
    }).map((o) => {
      const blow = this.blows.get(o.guid);
      const dist = straightDist(o);
      const wall = aware && (inMonsterRange(o, range) || onFellow.has(o.guid)) ? this.lineOfFire(o.guid) : null;
      const lof = wall || (aware && this.boltRefused(o.guid, stance));
      if (wall && flies) {
        const waits = threat(o) && seeks;
        this.unplanned.set(o.guid, { why: `there is no line of fire to it (a wall or object between you)${waits ? ': waiting for it to come round' : threat(o) ? ', and SeekLineOfFire is off' : ''}`, aside: !waits });
      }
      return {
        guid: o.guid, name: o.name, dist, relBearing: o.relBearing, ...(o.health !== undefined ? { health: o.health } : {}), ...(blow !== undefined ? { lastDamage: blow } : {}),
        ...(lof ? { blocked: true } : {}), ...(this.magicImmune.has(o.guid) ? { magicImmune: true } : {}),
        ...(onFellow.has(o.guid) && dist <= guardRange ? { onFellow: true } : {}), ...(dist > range && inMonsterRange(o, range) ? { attackerInRange: true } : {}),
        ...(o.attackingYou ? { hittingYou: true } : {}),
      };
    });
    const monsters = near.filter((m) => m.dist <= range || m.onFellow || m.attackerInRange);
    const petMonsters = near.filter((m) => m.dist <= petRange);
    const hasTarget = ctx.combat && monsters.length > 0;

    // 1. Critical pea splitting (SpellCompMin-Critical: above healing).
    const critical = this.splitStep(p, settings, 'critical');
    if (critical) return critical;

    // 2. Recharge.
    const recharge: RechargeInput = {
      vitals: { health: { cur: me.health.cur, max: me.health.max }, stamina: { cur: me.stamina.cur, max: me.stamina.max }, mana: { cur: me.mana.cur, max: me.mana.max } },
      stance, hasTarget, settings, spells, skills, unpaid: this.unpaid, cannotAttack: this.shortOfAttacks, consumables: this.items(p.vtank.consumables), rechargeFamilies: fam.recharge,
      fellows: this.withNetFellows(this.api.fellowsNear(), snap.nearby, me.guid, net), boost: this.boostPoints(settings, stance),
      // Items-tab casters whose own spell recharges (wands, Healer's Heart): rechargePlan's caster items.
      // One whose use was just refused waits (itemHeld), so it isn't wielded and used again at every step.
      casterItems: this.tabItems(p).filter((i) => ((i.itemType ?? 0) & 0x8000) !== 0 && !this.itemHeldNow(`i${i.guid}`)), level: me.level,
      // The world's server family: a kit's success chance is ACE's rule or the GDLE family's (kitSuccessChance).
      server: this.api.serverFamily(),
      manaCost: (id) => this.api.manaCostOf(id, 'self')?.expected,
    };
    let r = planRecharge(recharge);
    const instead = r?.kind === 'cast' ? r.spell.name : r?.kind === 'use' || r?.kind === 'item' ? r.item.name : '';
    if (stance === 'magic' && r?.kind !== 'stance') this.lookForFallback('recharge', `${instead}|${r?.why ?? ''}|${VITAL_NAMES.map((v) => Math.floor((me[v].cur * 20) / Math.max(1, me[v].max))).join()}`, (s) => fam.recharge.bySpell.has(s.id), (short) => {
      const w = planRecharge({ ...recharge, spells: [...spells, ...short], unpaid: [] });
      return w?.kind === 'cast' ? { spell: w.spell, doing: instead ? `${r?.kind === 'cast' ? 'casting' : 'using'} ${instead} instead of ${w.spell.name}` : `going without ${w.spell.name}` } : null;
    });
    // The same potion, elixir or food again within RECHARGE_REUSE_MS and its vital no higher than before the last one: that
    // use didn't land (a refusal, a busy client), so it is held for that long rather than sent twice a second. "Bulwark
    // fights" logged "stamina 27% < 50% … using Stamina Elixir on yourself" twice a second for 5 s, every one refused
    // (Mountain Keep, 2026-10-18 01:45:15–01:45:20Z). A kit is retried as VTank does (a failed bandaging is a roll).
    const reuse = r?.kind === 'use' && !r.onYou ? this.lastDrink : null;
    const vitalOf = (why: string): 'health' | 'stamina' | 'mana' | null => (/^(health|stamina|mana)\b/.exec(why)?.[1] as 'health' | 'stamina' | 'mana' | undefined) ?? null;
    if (reuse && r?.kind === 'use' && reuse.guid === r.item.guid && this.now() - reuse.at < VtMacro.RECHARGE_REUSE_MS) {
      const v = vitalOf(r.why);
      if (v && me[v].cur <= reuse.cur) {
        const held = r;
        if (!reuse.said) { reuse.said = true; return { label: `recharge: ${held.why}`, run: async () => ({ ok: false, message: `${held.item.name} again so soon: the last one didn't raise your ${v} (${reuse.cur} then, ${me[v].cur} now), so it waits ${Math.round(VtMacro.RECHARGE_REUSE_MS / 1000)} s rather than being sent again` }) }; }
        r = null;
      }
    }
    if (r) {
      const does = { does: 'recharge' as const, ...(r.mark ? { mark: r.mark } : {}) };
      // A kit, a potion or a spell between swings: the attack order is sent afresh after it, not waited on as if still going.
      this.lastAttack = null;
      if (r.kind === 'item') return r.wield
        ? { ...does, label: `recharge: ${r.why}: wielding ${r.item.name}`, run: async () => this.wield(p, r.item.guid) }
        : { ...does, label: `recharge: ${r.why}`, run: async () => {
          const res = this.useCaster(r.item.guid, r.target ?? 'self', settings);
          if (!res.ok) this.itemHeld.set(`i${r.item.guid}`, this.now() + VtMacro.REFUSED_RETRY_MS);
          return res;
        } };
      if (r.kind === 'cast') return { ...does, label: `recharge: ${r.why}`, run: () => { this.castSpent(settings); return this.cast(r.spell.id, r.target ?? 'self'); } };
      // A kit on you, food or a potion by a plain use; a swing under way is broken off first and the drink waited out
      // (AgentApi.useCarried: the client takes no use while a swing is in progress), and the attack is sent afresh next.
      if (r.kind === 'use') {
        const use = r;
        const v = vitalOf(use.why);
        return { ...does, label: `recharge: ${use.why}`, run: async () => {
          if (!use.onYou && v) this.lastDrink = { guid: use.item.guid, cur: me[v].cur, at: this.now(), said: false };
          return this.api.useCarried(use.item.guid, use.onYou ? 'self' : undefined);
        } };
      }
      // Switching to magic mode to recharge starts the recharge boost.
      if (r.to === 'magic') return { ...this.toMagic(p, `recharge: ${r.why}`, () => { this.boostUntil = this.now() + Math.max(0, Number(opt(settings, 'RechargeBoostTimeSeconds')) || 0) * 1000; }), ...does };
      return { ...does, label: `recharge: ${r.why}`, run: () => this.switchMode(p, r.to) };
    }

    // 3. Worn items' mana.
    const mana = this.manaStep(p, settings);
    if (mana) return mana;

    // 3b. Beyond VTank (FollowLeash): the Follow route's leader past the leash goes first (the engine's Follow walks you
    // back, as no step is due), unless a monster is hitting you. Arcanist's routine bolted a mild Dark Marionette chasing
    // Bulwark from where it stood while Bulwark walked on, 16–17 m then 28 m ahead ("Where you off to?", Aerbax
    // Laboratory, 2026-10-18 14:17:27–37Z); it followed only between bolts.
    if (!near.some((m) => m.hittingYou) && this.followLeash?.()) { this.passWhy = 'the one you follow is past the leash (FollowLeash): going after them first'; return null; }

    // 4. Buffs whose time left is below RebuffTimeRemainingSeconds (a Force Buff round first), a monster
    // in range or not: VTank's BuffSelfNormal sits above Attack. Then SpellCompMin-Normal pea splitting.
    // Beyond VTank (FightBeforeBuffs): with a monster in range on you or coming at you, the rebuff waits for the fight,
    // up to that many seconds of it (fightHold), and only while there is something the macro can do in it: with no pet to
    // call and no attack or cast to make, it goes in below, before anything lets the route walk on.
    this.pressed = seen.some((o) => !!o.attackingYou || (!!o.comingAtYou && !o.comingAtYouStuck));
    const buff = this.buffStep(p, settings, ctx, fam, spells, skills, me.level, stance, false);
    const held = ctx.boostedNav ? null : this.fightHold(buff, settings, ctx.combat, seen.filter((o) => monsters.some((m) => m.guid === o.guid)));
    if (buff && !held) return buff;
    const normalSplit = this.splitStep(p, settings, 'normal');
    if (normalSplit) return normalSplit;

    // 5. A level-7 vuln on you (Cast Dispel Self, Use Dispel Items): VTank's POSTBUFF rules.
    const dispel = this.dispelStep(fam, settings, spells, skills);
    if (dispel) return dispel;

    // 5b. A summoning essence down to PetRefillCount-Normal charges (VTank's RefillPetChargesNormal, above the fellowship manager).
    const refill = this.refillStep(p, settings, stance, 'PetRefillCount-Normal');
    if (refill) return refill;

    // 6. Auto Fellow Mgmt: a /tell command while you lead the fellowship.
    const fellow = this.fellowStep(settings);
    if (fellow) return fellow;
    if (ctx.boostedNav) return null;

    // 7. A pet when the fight is big enough, then combat.
    // One roll a pass, so the fallback's second look picks the same element (Random damage type).
    let roll: number | null = null;
    const combatBase = (): Omit<CombatInput, 'monsters'> => {
      const wieldedItems = this.api.inventory().filter((i) => i.where === 'equipped');
      const itemNames = p.vtank.items.map((x) => x.name);
      const table = this.api.spellTableData();
      return {
        rows: p.vtank.monsters, spells, skills, items: this.items(undefined, [...itemNames, ...p.vtank.consumables]), itemNames,
        // The entries with their object ids: an entry added from the pack means THAT object (BUG.vtank-same-name-weapon-swap).
        itemEntries: p.vtank.items,
        wielded: { weapon: wieldedWeapon(wieldedItems)?.item.name, offhand: wornShield(wieldedItems)?.name },
        random: () => (roll ??= this.random()),
        stance, settings, castLog: this.castLog, now: this.now(), selectedGuid: this.api.selectedGuid(), families: fam.combat,
        ...(this.monsterFacts ? { monsterFacts: this.monsterFacts } : {}),
        ...(this.specialAmmo?.size ? { specialAmmo: (n: string) => this.specialAmmo?.get(n.toLowerCase()) ?? 0 } : {}),
        lastTarget: this.lastTarget,
        pickedByHand: this.picked?.() ?? null,
        // The Items tab's Hands column (an entry's by its object id when it has one, else by name).
        hands: (item) => p.vtank.items.find((e) => e.hands !== undefined && vtItemIs(e, item))?.hands,
        // Item debuffs (casters, cast-on-strike weapons, grenades) read their spells from the era's table; Drain Auto plans with your health.
        ...(table ? { spellInfo: (id: number) => table.spells.get(id) } : {}),
        consumableNames: p.vtank.consumables,
        debuffItemHeld: (guid: number) => this.itemHeldNow(`i${guid}`),
        vitals: { health: me.health.cur, maxHealth: me.health.max },
        ...(this.drainRows ? { drainTable: this.drainRows } : {}),
      };
    };
    // A pet counts every monster within pet range, which may reach past Monster Range.
    if (ctx.combat && petMonsters.length) { const pet = this.petStep(p, settings, combatBase(), petMonsters); if (pet) return pet; }

    // 7a. Beyond VTank (SeekLineOfFire): bolts from this very spot do nothing to any of the monsters round you.
    if (hasTarget) { const off = this.deadSpotStep(settings, stance, monsters, this.roams()); if (off) return off; }

    if (hasTarget) {
      const loading = this.monstersLoading;
      if (loading) return { label: 'combat: reading the monster table', run: async () => { await loading; return { ok: true, message: 'monster table read' }; } };
      const c = planCombat({ ...combatBase(), monsters });
      if (c) {
        this.shortOfAttacks = false;
        const waits = held?.();
        if (waits) return waits;
        const tm = monsters.find((m) => m.guid === (c as { target?: number }).target);
        if (tm && (c.kind === 'cast' || c.kind === 'attack')) this.lookForAttackFallback(c, tm, combatBase(), monsters);
        const name = tm?.name;
        if (name && 'target' in c) this.fought.set(c.target, { name, at: this.now() });
        // The monster acted on: the sticky last target, and the one the HP tracker follows.
        // An order refused before it went out is no fighting it: 30 s of refusals made a ghost of a monster beside the mage.
        const acted = (guid: number, attack: boolean) => { this.lastTarget = guid; this.lastWasAttack = attack; };
        const engage = (guid: number, sent: boolean) => { if (tm) this.targets.engage(guid, tm.name, tm.health, sent); };
        // UseBreakableTurnTo: turn to face the monster ourselves before a bolt, arc, streak or martyr (VTank turns with its
        // own movement, which it can drop when it changes its mind, rather than the cast's own turn; within 2° is facing).
        // One turn per monster every 3 s: right beside it (1 m) the bearing never settles within 2°, and the macro had
        // turned for ever without casting (Sparring Golem, 2026-10-11); the cast turns you itself after that.
        const turnedAt = this.turnedAt.get(c.kind === 'cast' ? c.target : -1) ?? -Infinity;
        if (c.kind === 'cast' && c.projectile && tm && Math.abs(tm.relBearing) > 2 && opt(settings, 'UseBreakableTurnTo') === true && this.now() - turnedAt > 3000) {
          this.turnedAt.set(c.target, this.now());
          return { label: `combat: turning to face ${tm.name} for ${c.spell.name}`, run: async () => this.api.turn(c.target) };
        }
        if (c.kind === 'use-item') return { does: 'debuff', label: `combat: ${c.why}`, run: async () => {
          // A caster's own debuff, used on the monster; logged when the server says "<caster> cast <spell> on <monster>".
          acted(c.target, false);
          const since = this.api.currentSeq();
          const res = this.useCaster(c.item.guid, c.target, settings);
          if (!res.ok) { this.itemHeld.set(`i${c.item.guid}`, this.now() + VtMacro.REFUSED_RETRY_MS); return res; }
          for (let w = 0; w < 15 && !this.castLog.some((x) => x.guid === c.target && x.category === c.spell.category && x.at >= this.now() - 4000); w++) {
            await new Promise((ok) => setTimeout(ok, 200));
            this.noteFights(settings);
          }
          const said = this.api.eventsSince(since).filter((e) => e.type === 'chat').map((e) => e.text);
          // Not on (resisted, no answer): the caster waits 10 s before it is wielded and used again, rather than at every
          // step, with the main weapon wielded back between (a refused use waits 30 s, VTank's hold, above).
          const on = this.castLog.some((x) => x.guid === c.target && x.category === c.spell.category && x.at >= this.now() - 8000);
          if (!on) this.itemHeld.set(`i${c.item.guid}`, this.now() + VtMacro.ITEM_DEBUFF_MISS_MS);
          return { ok: res.ok, message: [res.message, ...said.map((l) => `  ${l}`)].join('\n') };
        } };
        if (c.kind === 'cast') return { does: c.debuff ? 'debuff' : 'attack', label: `combat: ${c.why}`, run: async () => {
          this.castSpent(settings);
          acted(c.target, false);
          const res = await this.cast(c.spell.id, c.target);
          // A wall or the ground in the way, or beyond the spell's reach: leave this one a while rather than asking again.
          if (!res.ok && /no line of fire/i.test(res.message)) this.blocked.set(c.target, { until: this.now() + VtMacro.REFUSED_ASIDE_MS, why: 'line' });
          else if (!res.ok && /out of range/i.test(res.message)) this.blocked.set(c.target, { until: this.now() + VtMacro.REFUSED_ASIDE_MS, why: 'range', ...(tm ? { dist: tm.dist } : {}) });
          engage(c.target, res.ok || !!res.serverSilent || castReplyLines(res).length > 0);
          this.noteCastAt(c.target, name ?? `#${c.target.toString(16)}`, tm?.health, res, c.spell.name, ts);
          // A debuff counts only once the server says it went on ("You cast Imperil Other I on Drudge
          // Skulker"): a resist, a fizzle or no answer leaves it due, so it is cast again (VTank
          // DebuffScheduler records only a success). Before 2026-10-11 a resisted debuff was logged for
          // its whole duration and never recast.
          if (c.spell.duration > 0 && castConfirmed(res, c.spell.name)) {
            this.castLog.push({ guid: c.target, category: c.spell.category, at: this.now(), duration: c.spell.duration });
            activeUbNet()?.shareCast(c.target, c.spell.id, c.spell.duration * 1000);
          }
          if (this.castLog.length > 200) this.castLog.splice(0, this.castLog.length - 200);
          return res;
        } };
        if (c.kind === 'attack') return { does: 'attack', label: `combat: ${c.why}`, run: async () => {
          // One attack order per target: sending it again restarts the run-up. Then wait for it to end
          // (or 10 s, so recharging gets a look in); a fresh decision on the same target just waits on.
          const since = this.api.currentSeq();
          const same = this.lastAttack && this.lastAttack.guid === c.target && this.now() - this.lastAttack.at < 60_000;
          // AutoAttackPower / UseRecklessness: the bar for the row's element and the wielded weapon (attackPower.ts).
          // A swing or throw for a weapon's or grenade's debuff is logged when the server says it went on (noteSpellLine).
          const power = same ? 'bar' : autoAttackPower({ element: c.element ?? null, items: this.items(), settings, skills });
          acted(c.target, true);
          const res = same ? { ok: true, message: `still fighting #${c.target.toString(16)}` } : this.api.attack(c.target, { height: vtAttackHeight(settings), power, far: true });
          engage(c.target, res.ok);
          if (!same && res.ok) this.lastAttack = { guid: c.target, at: this.now() };
          if (!res.ok) {
            // Refused (another floor, a drop, a fellow left behind, not attackable): the next monster, not the same order again.
            if (!res.targetGone) this.blocked.set(c.target, { until: this.now() + VtMacro.REFUSED_ASIDE_MS, why: 'attack', said: res.message.split('\n')[0].replace(/\.$/, '') });
            return res;
          }
          // Watched in half-second slices: a vital under its own mark (Recharge-Norm-*: the vitals-low event wakes only at
          // 60%, so a 70% heal mark waited out the swing's 10 s), a monster newly on a fellow (ProtectFellows) or the
          // player taking over ends the wait, and the next decision heals, restams or peels. Before 2026-10-17 a tank at
          // 65% swung on for 10 s under three Tusker Liberators.
          const onFellowBefore = beyondSetting(settings, 'ProtectFellows') ? this.monstersOnFellows() : null;
          let end: { type: string } | undefined;
          // The end is read off the events since the order (a slice's wait may start after it came).
          // Any of these ends the wait (as the single 10 s wait did); `end` is the one about this fight.
          const evs = () => this.api.eventsSince(since).filter((e) => e.type === 'target-died' || e.type === 'target-lost' || e.type === 'death' || e.type === 'vitals-low');
          const about = () => evs().find((e) => e.guid === c.target || e.type === 'death' || e.type === 'vitals-low');
          // Twenty slices: the wait's own clock, as the single 10 s wait had (not the host's, which a test may run apart).
          for (let i = 0; i < 20 && !evs().length; i++) {
            const ev = await this.api.waitFor({ types: ['target-died', 'target-lost', 'death', 'vitals-low'] }, 500);
            if (ev.length || evs().length || this.held?.() || this.floorHurts?.()) break;
            if (this.belowMark(settings)) { end = { type: 'vitals-low' }; break; }
            // The monster turned back up a storey or went the long way round while the run-up chased it: let it go, said.
            if (skipUnreachable && me.indoors && c.target !== picked) {
              const why = this.api.meleeChaseBar(c.target);
              if (why) {
                this.api.stopMoving();
                this.chaseBlocked.set(c.target, this.now() + VtMacro.CHASE_BLOCK_MS);
                this.lastAttack = null;
                this.noteChaseBar(c.target, name ?? `#${c.target.toString(16)}`, why, true);
                return { ok: false, message: `stopped running after ${name ?? `#${c.target.toString(16)}`}: ${why}` };
              }
            }
            if (onFellowBefore && [...this.monstersOnFellows()].some((g) => g !== c.target && !onFellowBefore.has(g))) break;
          }
          end ??= about();
          if (end && end.type !== 'vitals-low') this.lastAttack = null;
          // The attack gave it up (no clear shot, out of reach after closing in) with it still there: no target for a while
          // unless it is on you, or the next pass would order the same attack again.
          if (end?.type === 'target-lost') this.chaseBlocked.set(c.target, this.now() + VtMacro.CHASE_BLOCK_MS);
          return res;
        } };
        // A weapon or mode change ends the server's attack: the next attack order is sent afresh (a grenade or a
        // cast-on-strike weapon is wielded mid-fight for its debuff, then the row's weapon again).
        if (c.kind === 'equip') return { does: 'switch', label: `combat: ${c.why}`, run: async () => { this.lastAttack = null; return this.wield(p, c.item.guid); } };
        if (c.to === 'magic') return { ...this.toMagic(p, `combat: ${c.why}`), does: 'switch' };
        return { does: 'switch', label: `combat: ${c.why}`, run: () => { this.lastAttack = null; return this.switchMode(p, c.to); } };
      }
    }

    // No attack to make on what is left (its row attacks nothing, or nothing castable, wieldable or loaded does it).
    if (hasTarget) {
      this.healsBySpell = !!restoringSpell('health', { spells, skills, settings, rechargeFamilies: fam.recharge });
      const unpaidAttack = this.unpaid.length ? this.unpaidAttacks(combatBase()) : null;
      this.shortOfAttacks = false;
      const min = Number(opt(settings, 'AttackMinimumDistance')) || 0;
      for (const m of monsters) {
        if (this.unplanned.has(m.guid)) continue;
        if (m.blocked) { this.unplanned.set(m.guid, { why: 'there is no line of fire to it (a wall or object between you)', aside: this.fightsMelee(stance) }); continue; }
        if (m.dist < min) { this.unplanned.set(m.guid, { why: `it is nearer than AttackMinimumDistance (${min} m)`, aside: true }); continue; }
        const row = matchMonsterRow(p.vtank.monsters, m, { settings });
        const attacks = row.on.some((c) => c === 'A' || c === 'R' || c === 'S');
        const magic = this.noMagicUntil - this.now();
        const short = attacks && unpaidAttack ? unpaidAttack(m) : null;
        if (short) { this.unplanned.set(m.guid, { why: `the macro is ${outOfText(short.spell, short.missing)}, and has no other attack`, aside: true, short }); this.shortOfAttacks = true; this.targets.rest(); continue; }
        const bow = attacks ? this.api.inventory().find((i) => i.where === 'equipped' && ((i.itemType ?? 0) & 0x100) !== 0 && !/MissileAmmo/.test(i.slot ?? '')) : undefined;
        if (bow && outOfAmmo(this.items(), this.items().find((i) => i.guid === bow.guid))) { this.unplanned.set(m.guid, { why: `your ${bow.name} is out of ammunition: nothing you carry fits it`, aside: true }); continue; }
        this.unplanned.set(m.guid, { why: !attacks ? `its Monsters tab row ("${row.name}") has no attack column (A, R or S) on` : `${VtMacro.NO_ATTACK}${magic > 0 ? `; spells are left out for ${Math.ceil(magic / 1000)} s more, as the server refused magic mode` : ''}`, aside: true });
      }
    }

    // The rebuff held for a fight the macro can do nothing in now (a wall in every line, all blacklisted): it goes in, as
    // VTank has it (BuffSelfNormal, far above the route). Held on, the step came out empty and the route was walked with
    // every buff lapsed and the monster on you (an agent's mage, 2026-12-24).
    if (buff) return buff;

    // 7b. Beyond VTank (SeekLineOfFire): a caster with no line of fire to a monster on you, coming at you or on a fellow
    // steps to where it has one, or says why it can't. VTank leaves a blocked monster for the pass and stands.
    if (ctx.combat) {
      const navigates = opt(settings, 'EnableNav') === true && p.modules.navigation;
      const mayWalk = me.indoors && navigates && !this.staysPut?.();
      const guard = me.indoors && !navigates ? Math.min(VtMacro.LINE_WALK_MAX_M, beyondSetting(settings, 'GuardWalkDistance')) : 0;
      const seek = this.seekLineStep(settings, stance, seen, range, aware, mayWalk, guard, this.roams());
      if (seek) return seek;
    }

    // 8. Nothing to fight: crafting (AutoCraftItems, in peace mode), SpellCompMin-Idle pea splitting and
    // the idle buff top-off (IdleBuffTopoff: VTank's BuffSelfIdle, after Attack).
    if (monsters.some((m) => !this.setAside(m.guid))) return null;
    // 7c. Beyond VTank (GuardWalkDistance): back to the place it left for a line. With navigation on, the route says where.
    if (opt(settings, 'EnableNav') === true && p.modules.navigation) this.leavePost();
    const back = ctx.idle ? this.guardBackStep(settings, me.pos) : null;
    if (back) return back;
    const craft = this.craftStep(p, settings, stance, ctx.idle);
    if (craft) return craft;
    if (!ctx.idle) return null;
    // VTank's idle band: SplitPeasIdle, CraftFoodIdle, RefillPetChargesIdle, then BuffSelfIdle.
    return this.splitStep(p, settings, 'idle') ?? this.refillStep(p, settings, stance, 'PetRefillCount-Idle') ?? this.buffStep(p, settings, ctx, fam, spells, skills, me.level, stance, true);
  }

  /** When the fight began holding the rebuff (FightBeforeBuffs), and whether the routine's log was told; null: no hold. */
  private buffHold: { since: number; at: number; said: boolean; going: boolean } | null = null;
  /**
   * A hold not looked at for this long (ms) belongs to an earlier fight. The macro outlives a stop and a start, a hand walk
   * and a pause: a 21:24Z fight's clock let every missing bane in 12 s into the next one (JawnTide, 2026-12-28 22:00:14Z).
   */
  static readonly FIGHT_HOLD_STALE_MS = 15_000;
  /** Past FightBeforeBuffs seconds of a fight, a buff goes in once this little of it is left (s)… */
  static readonly FIGHT_REBUFF_S = 120;
  /** …and with one going in, those with this little left go with it: one round, one switch to the wand and back. */
  static readonly FIGHT_REBUFF_ROUND_S = 180;
  /** Whether a due buff can't wait for a fight past its FightBeforeBuffs seconds: not on, or running out. */
  private fightPressing(left: number | null | undefined): boolean {
    return left === null || left === undefined || left <= (this.buffHold?.going ? VtMacro.FIGHT_REBUFF_ROUND_S : VtMacro.FIGHT_REBUFF_S);
  }

  /**
   * Beyond VTank (FightBeforeBuffs, beyondVtank.ts): BuffSelfNormal's step, unless a monster you can fight in range is
   * hitting you or coming at you (not one stuck behind a wall). Then a rebuff (a cast, the switch to magic mode for one,
   * a buff item) waits while the fight lasts, up to FightBeforeBuffs seconds of it, after which one not on you, or
   * running out (fightPressing), goes in, so a long fight never runs them out. The rest wait on: every buff under
   * RebuffTimeRemainingSeconds went in at the 60 s mark, thirteen casts with five minutes left on each, while eleven Burun
   * hit a mage (JawnTide, 2026-12-28 17:26:55Z). A Force Buff round and the buff notes (no self version, an
   * untrained skill) are never held. VTank casts a due buff above Attack: "Arcanist fights" came out of the Aerbax
   * Laboratory portal into two Innocuous Dolls and cast Invulnerability Self VI and four banes (one new breastplate
   * lacked them) while they hit him, until he bolted them by hand (2026-10-18 18:40:05–18:40:17Z).
   * Null: not held (cast it now). Else held, and what it returns is the log's line on it, once a fight, for when the fight
   * has a step to give way to.
   */
  private fightHold(step: VtStep | null, settings: Record<string, string | number | boolean>, combat: boolean, inRange: ReadonlyArray<{ name: string; attackingYou?: number; comingAtYou?: string; comingAtYouStuck?: boolean }>): (() => VtStep | null) | null {
    const limit = Math.max(0, Number(beyondSetting(settings, 'FightBeforeBuffs')) || 0) * 1000;
    const threat = combat && limit > 0 ? inRange.filter((o) => !!o.attackingYou || (!!o.comingAtYou && !o.comingAtYouStuck)) : [];
    if (!threat.length) { this.buffHold = null; return null; }
    const now = this.now();
    if (this.buffHold && now - this.buffHold.at > VtMacro.FIGHT_HOLD_STALE_MS) this.buffHold = null;
    const hold = (this.buffHold ??= { since: now, at: now, said: false, going: false });
    hold.at = now;
    if (!step || !/^(?:buff: |buff item: )/.test(step.label) || /^buff: (?:no self version known|not kept up)/.test(step.label)) return null;
    if (now - hold.since >= limit && (hold.going = this.fightPressing(step.left))) return null;
    return () => {
      if (hold.said) return null;
      hold.said = true;
      const who = threat.slice(0, 3).map((o) => `${o.name} ${o.attackingYou ? 'on you' : 'coming at you'}`).join(', ');
      const what = step.spell ? `${step.spell} (${step.label.replace(/^buff(?: item)?: /, '').replace(/: switching to magic mode to cast$/, '')})` : step.label.replace(/^buff(?: item)?: /, '');
      const message = `the fight first (FightBeforeBuffs): ${who}; ${what} waits until it is over, or ${Math.round(limit / 1000)} s of it with under ${VtMacro.FIGHT_REBUFF_S} s of the buff left`;
      return { label: 'buff: waiting for the fight', run: async () => ({ ok: true, message }) };
    };
  }

  /**
   * The weapons a profile buffs: each carried Items-tab weapon not added "no buffs" (VTank, docs/vtank-macro-behavior.md
   * §5; of two same-named weapons, one listed by its object id with no buffs goes without), in the tab's order. With no
   * such weapon listed, the one in hand unless it is listed "no buffs" (a profile without an Items tab buffs what you hold).
   * An entry is one weapon: by its object id, or (no id) of the carried weapons of its name the one in hand, else the
   * first, so a pack twin of the same name is never buffed or wielded for it (BUG.vtank-same-name-weapon-swap).
   */
  private buffWeapons(p: RoutineProfile & { vtank: VtankProfileData }, inv: AgentItem[], inHand: { item: AgentItem; kind: WieldedKind } | null): Array<{ item: AgentItem; kind: WieldedKind }> {
    const noBuffs = (i: AgentItem): boolean => p.vtank.items.some((x) => x.noBuffs && vtItemIs(x, i));
    const out: Array<{ item: AgentItem; kind: WieldedKind }> = [];
    for (const x of p.vtank.items) {
      if (x.noBuffs) continue;
      const twins = inv.flatMap((i) => {
        if (!vtItemIs(x, i) || noBuffs(i) || out.some((o) => o.item.guid === i.guid)) return [];
        const kind = carriedWeaponKind(i);
        return kind ? [{ item: i, kind }] : [];
      });
      const pick = twins.find((w) => w.item.where === 'equipped') ?? twins[0];
      if (pick) out.push(pick);
    }
    if (out.length) return out;
    return inHand && !noBuffs(inHand.item) ? [inHand] : [];
  }

  /**
   * VirindiTank's buffing, in its two places in the rule list: `idleSlot` false is BuffSelfNormal (a buff
   * below RebuffTimeRemainingSeconds, and a Force Buff round), above Attack; true is BuffSelfIdle (the
   * IdleBuffTopoff top-off), when idle. Casting needs magic mode (a caster wielded on ACE): that is the
   * step first. Buffs on items (banes, impenetrability, weapon spells) are timed by the macro's own
   * item timers (itemBuffLedger.ts), as the effects list shows only your own enchantments.
   */
  private buffStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, ctx: { buffing: boolean; idle: boolean }, fam: NonNullable<typeof this.fam>, spells: PlanSpell[], skills: PlanSkill[], level: number, stance: Stance, idleSlot: boolean): VtStep | null {
    if (!ctx.buffing && !(this.forced && !idleSlot)) return null;
    // The weapons this profile buffs (VTank: each Items-tab weapon not added "no buffs", docs/vtank-macro-behavior.md §5),
    // by their EquipMask / ItemType numbers (wieldedWeapon.ts): the auras wanted are those any of them takes, whatever is
    // in hand. Keyed on the hand alone, a melee routine that buffs with a listed wand looped: Blood Drinker due with the
    // sword in hand, the wand wielded to cast it, then (a wand takes caster auras) nothing due, the sword wielded back for
    // the fight, round again, Blood Drinker never cast (BUG.vtank-melee-aura-wand-loop, a player's report 2026-11-19).
    const inv = this.api.inventory();
    const inHand = wieldedWeapon(inv);
    const buffWeapons = this.buffWeapons(p, inv, inHand);
    const ref = (i: { guid: number; name: string }): ItemRef => ({ guid: i.guid, name: i.name });
    // The macro's own timers, or a cast you saw land on them (by hand too: AgentApi.gearSpellLeftOn), whichever is longer.
    const leftOn = (on: ItemRef[], spell: PlanSpell, own: number | null): number | null => this.gearLeft(on, spell, own);
    const weaponLeft = (w: ItemRef, spell: PlanSpell): number | null => leftOn([w], spell, this.itemTimers.remainingOn(w, spell.category, spell.power));
    // A weapon spell cast on an item (Dark Majesty, 1999: Blood Drinker goes on the weapon, not on you) goes on each listed
    // weapon of a kind that takes it, the one with the least left first, wielded or in a pack (ACE and GDLE take a target
    // in your inventory: Player_Magic GetInventoryItem, GDLE g_pWorld->FindObject); never on the wand in hand to cast it.
    const takers = (aura: WeaponAura | undefined): ItemRef[] => buffWeapons.filter((w) => !aura || WEAPON_AURAS[w.kind].includes(aura)).map((w) => ref(w.item));
    const weaponFor = (x: { aura?: WeaponAura; spell: PlanSpell }): ItemRef | null => {
      let best: { w: ItemRef; left: number } | null = null;
      for (const w of takers(x.aura)) {
        const left = weaponLeft(w, x.spell) ?? -1;
        if (!best || left < best.left || (left === best.left && w.guid === inHand?.item.guid)) best = { w, left };
      }
      return best?.w ?? null;
    };
    const buffInput: BuffPlanInput = {
      spells, skills, settings, idle: idleSlot && ctx.idle, families: fam.buff, level, wielded: [...new Set(buffWeapons.map((w) => w.kind))],
      active: this.api.activeSpellsNow(), extraBuffs: p.vtank.extraBuffs, blacklistedBuffs: p.vtank.blacklistedBuffs,
      recastExtra: this.now() < this.recastUntil ? Math.max(0, Number(opt(settings, 'BuffCastRecast_Seconds')) || 0) : 0,
      itemRemaining: (target, spell, aura) => {
        if (target === 'armor') { const on = this.wornVestments(); return leftOn(on, spell, this.itemTimers.remainingOnAll(on, spell.category, spell.power)); }
        // Up while every weapon it goes on has it: the least left of them.
        let least: number | null = Infinity;
        for (const w of takers(aura)) {
          const left = weaponLeft(w, spell);
          if (left === null) return null;
          least = Math.min(least, left);
        }
        return least === Infinity ? null : least;
      },
      castsOnYou: (s) => this.api.castsOnYou(s),
      minChance: Math.max(0, Number(beyondSetting(settings, 'BuffMinLandChance')) || 0) / 100,
    };
    const b = planBuffs(buffInput);
    // A family you know only Other spells of: said once (not every buff cycle), never cast on you.
    const unsaid = b.noSelf.filter((x) => !this.noSelfNoted.has(x.category));
    if (unsaid.length) {
      for (const x of unsaid) this.noSelfNoted.add(x.category);
      const message = unsaid.map((x) => `${x.why}: no self version known: ${this.selfVersionName(x.other)} (${x.other.name} goes on someone else only)`).join('; ');
      return { label: 'buff: no self version known', run: async () => ({ ok: true, message }) };
    }
    // A self buff of an untrained skill (Invulnerability Self with Melee Defense untrained): VTank keeps only trained skills
    // up, so it is never recast. Said once, with how to have it kept, so a hand recast isn't read as the routine forgetting.
    const untrainedUnsaid = b.untrained.filter((x) => !this.noSelfNoted.has(x.category));
    if (untrainedUnsaid.length) {
      for (const x of untrainedUnsaid) this.noSelfNoted.add(x.category);
      const message = untrainedUnsaid.map((x) => `${this.selfVersionName(x.spell)} (${x.skill} untrained)`).join(', ');
      return { label: 'buff: not kept up, the skill untrained (VTank buffs trained skills only; Extra Buff Spells adds one)', run: async () => ({ ok: true, message }) };
    }
    // A weapon spell cast on an item with no listed (or wielded) weapon of a kind that takes it: nothing to cast it at.
    const noWeapon = (x: { target: string; aura?: WeaponAura; spell: PlanSpell }): boolean => x.target === 'weapon' && !x.spell.self && !takers(x.aura).length;
    b.due = b.due.filter((x) => !noWeapon(x)); b.wanted = b.wanted.filter((x) => !noWeapon(x));
    // Nothing worn for an armor buff to go on: the server would enchant nothing, so it is never due.
    if (!this.wornVestments().length) { b.due = b.due.filter((x) => x.target !== 'armor'); b.wanted = b.wanted.filter((x) => x.target !== 'armor'); }
    // A due buff at a lower level, or left out, for want of components.
    if (!idleSlot) this.lookForFallback('buff', b.due.map((x) => x.spell.id).join(), (s) => s.buff, (short) => {
      const cats = new Set(short.map((s) => s.category));
      const w = planBuffs({ ...buffInput, spells: [...spells.filter((s) => cats.has(s.category)), ...short] })
        .due.find((x) => short.includes(x.spell) && !noWeapon(x) && (x.target !== 'armor' || this.wornVestments().length > 0));
      if (!w) return null;
      const lower = b.wanted.find((x) => x.spell.category === w.spell.category);
      return { spell: w.spell, doing: lower ? `casting ${lower.spell.name} instead of ${w.spell.name}` : `going without ${w.spell.name}` };
    });
    // Kept while the pack can't pay for all of it: the round it is short for, not the few buffs left payable.
    const pass = b.wanted.flatMap((x) => Array<SupplySpell>(x.target === 'weapon' && !x.spell.self ? takers(x.aura).length : 1).fill({ id: x.spell.id, name: x.spell.name, components: this.api.spellComponents(x.spell.id) }));
    if (!this.unpaid.length || pass.length >= this.buffPass.length) this.buffPass = pass;
    /** An item buff: a bane on the armor, or a weapon spell cast at a weapon (not an Aura on yourself). */
    const onItem = (x: { target: string; spell: PlanSpell }, w: ItemRef | null): 'weapon' | 'armor' | null => (x.target === 'armor' ? 'armor' : x.target === 'weapon' && w && !x.spell.self ? 'weapon' : null);
    const toMagicFirst = (label: string): VtStep | null => (stance !== 'magic' ? this.toMagic(p, `${label}: switching to magic mode to cast`) : null);
    if (this.forced && !idleSlot) {
      const f = this.forced;
      const nx = b.wanted.find((w) => !f.done.has(w.spell.category));
      if (!nx) this.forced = null;
      else {
        const mode = toMagicFirst(`force buff: ${nx.why}${this.levelNote(nx)}${this.leftNote(nx)}`);
        if (mode) return mode;
        const category = nx.spell.category;
        const w = nx.target === 'weapon' && !nx.spell.self ? weaponFor(nx) : null;
        const target = w ? w.guid : 'self';
        const item = onItem(nx, w);
        return { label: `force buff: ${nx.why}${this.levelNote(nx)}${this.leftNote(nx)}`, run: async () => {
          const sentAt = this.now();
          this.castSpent(settings);
          const res = await this.castBuff(nx.spell, target, settings);
          if (this.forced !== f) return res; // cancelled (or restarted) meanwhile
          // A buff on an item is done on the server's success line naming it (and goes in the item timers).
          if (item) {
            if (this.noteItemBuff(res, nx.spell, item, w)) { f.done.add(category); this.rebuffed?.(); return res; }
          } else {
            // Done only once the enchantment is on: refreshed past what was left before the cast.
            // What was left then has run down since; a recast puts the clock back up past that.
            const left = (): number | null => (nx.remaining === null ? null : nx.remaining - (this.now() - sentAt) / 1000);
            let after = this.familyRemaining(category, nx.spell.power);
            for (let w = 0; w < 10 && res.ok && !landed(left(), after); w++) { await new Promise((ok) => setTimeout(ok, 200)); after = this.familyRemaining(category, nx.spell.power); }
            const unseen = nx.remaining === null && after === null && castConfirmed(res, nx.spell.name);
            const permanent = res.ok && nx.remaining === Infinity && after === Infinity;
            if (landed(left(), after) || unseen || permanent) { f.done.add(category); this.rebuffed?.(); return res; }
          }
          const tries = (f.tries.get(category) ?? 0) + 1;
          f.tries.set(category, tries);
          if (tries >= FORCE_TRIES) { f.done.add(category); return { ok: false, message: `force buff: ${nx.spell.name} didn't take after ${tries} casts; moving on` }; }
          return { ok: false, message: `force buff: ${nx.spell.name} didn't take (${res.ok ? 'no enchantment seen' : res.message.split('\n').slice(1).join(' ').trim() || 'not cast'}); casting it again` };
        } };
      }
    }
    // A family whose casts keep not taking (no answer, a refusal, fizzles) rests a minute after three in a
    // row, so a buff that can't go on never holds the fight up for good (buffs now come before Attack).
    const t = this.now();
    const me = this.api.self();
    const mana = me?.mana.cur ?? 0;
    // A bane or Impenetrability costs more for each piece you wear (ACE), whoever's name it is cast under.
    const costOf = (x: { spell: PlanSpell; target: string }): number => this.api.manaCostOf(x.spell.id, x.target === 'weapon' && !x.spell.self ? null : 'self')?.expected ?? 0;
    // One that costs more than all the mana you can hold never goes on.
    const open = ctx.buffing ? b.due.filter((x) => !((this.buffMisses.get(x.spell.category)?.until ?? 0) > t) && (costOf(x) <= mana || costOf(x) <= (me?.mana.max ?? Infinity))) : [];
    const total = (xs: typeof open): number => xs.reduce((n, x) => n + costOf(x), 0);
    if (ctx.buffing && total(open) <= mana) { this.manaStood = 0; this.manaShortSaid = false; this.buffManaRest = 0; }
    // Standing for mana (manaStood): only for a routine that fights with spells, which can do nothing without mana either,
    // and only when it can get enough for its buffs: they fit in a full bar, or it has a Stamina to Mana worth casting.
    // Any other casts what its mana pays for, a batch a minute, and hunts meanwhile: a level 1 fighter with 20 mana stood
    // in magic mode through its whole run, 30 s of regeneration a buff, two monsters 5 m away (2026-12-24).
    const stands = (): boolean => this.manaStood < MANA_STAND_MS && buffWeapons.length > 0 && buffWeapons.every((w) => w.kind === 'caster')
      && (total(b.wanted) <= (me?.mana.max ?? 0) || spells.some((s) => { const f = fam.recharge.bySpell.get(s.id); return f?.kind === 'stam-to-mana' && f.self && manaTransferWorth(f, me?.stamina.max ?? 0, this.api.manaCostOf(s.id, 'self')?.expected); }));
    // In a fight the ones that can't wait come first (fightHold lets only them in), each kind in the plan's own order.
    if (!idleSlot && this.pressed && Number(beyondSetting(settings, 'FightBeforeBuffs')) > 0) open.sort((x, y) => Number(this.fightPressing(this.heldLeft(y))) - Number(this.fightPressing(this.heldLeft(x))));
    let next = t < this.buffManaRest ? undefined : open[0];
    if (next && costOf(next) > mana) {
      const short = next;
      if (!this.pressed && stands()) {
        const need = costOf(short);
        return { label: `buff: ${short.why}${this.levelNote(short)}`, spell: short.spell.name, run: async () => {
          const from = this.now();
          const now = (): number => this.api.self()?.mana.cur ?? 0;
          for (let w = 0; w < 15 && now() < need && !this.held?.() && !this.floorHurts?.(); w++) await new Promise((ok) => setTimeout(ok, 200));
          this.manaStood += Math.max(this.now() - from, 1000);
          return now() >= need ? { ok: true, message: `mana ${now()}: enough for ${short.spell.name}` } : { ok: false, message: `${MANA_WAIT} (${now()} of ${need}): waiting for it to come back` };
        } };
      }
      next = open.find((x) => costOf(x) <= mana);
      // With a monster on you the fight goes on; the standing, if any, comes after it.
      if (!next && !(this.pressed && stands())) {
        this.buffManaRest = t + MANA_REST_MS;
        if (!this.manaShortSaid) {
          this.manaShortSaid = true;
          const message = `${open.length} buffs due (about ${total(open)} mana) and you have ${mana} of ${me?.mana.max ?? 0}: carrying on without them, and casting what your mana pays for every ${MANA_REST_MS / 1000} s`;
          return { label: 'buff: mana short', run: async () => ({ ok: true, message }) };
        }
      }
    }
    // No spell due: a buff gem, food or potion (VTank tries its consumables after its spells).
    if (!next) return ctx.buffing ? this.buffItemStep(p, settings, idleSlot && ctx.idle, skills, level) : null;
    // A buff the server has said twice landed, the second time within RECAST_HOLD_WINDOW_MS of the first, and
    // that the plan wants yet again at once is not cast again: the family rests (as after three misses) and
    // the log says so. Whatever makes the plan misread it (a level shorter than the rebuff threshold, an
    // enchantment the effects list doesn't show), it can't recast every step: Night Runner went on 46 times
    // in 150 s and the macro never fought (2026-11-19). One quick recast is let through (a dispel, a restart).
    const lastLanding = this.buffLanded.get(next.spell.category);
    if (lastLanding && lastLanding.quick >= 1 && t - lastLanding.at < RECAST_HOLD_WINDOW_MS) {
      const cat = next.spell.category;
      this.buffLanded.delete(cat);
      this.buffMisses.set(cat, { n: 0, until: t + RECAST_HOLD_MS });
      const left = next.remaining === null ? 'not in your effects' : `${Math.round(next.remaining)} s left`;
      const message = `${next.spell.name} landed ${Math.round((t - lastLanding.at) / 1000)} s ago and is due again (${left}); held ${RECAST_HOLD_MS / 1000} s, not recast`;
      return { label: `buff: held: ${next.why}, due again right after it landed`, run: async () => ({ ok: true, message }) };
    }
    const mode = toMagicFirst(`buff: ${next.why}${this.levelNote(next)}${this.leftNote(next)}`);
    if (mode) return { ...mode, spell: next.spell.name, left: this.heldLeft(next) };
    const w = next.target === 'weapon' && !next.spell.self ? weaponFor(next) : null;
    const target = w ? w.guid : 'self';
    const item = onItem(next, w);
    const onWhat = w && w.guid !== inHand?.item.guid ? ` (on ${w.name})` : '';
    return { label: `buff: ${next.why}${this.levelNote(next)}${this.leftNote(next)}${onWhat}`, spell: next.spell.name, left: this.heldLeft(next), run: async () => {
      this.castSpent(settings);
      const res = await this.castBuff(next.spell, target, settings);
      const ok = item ? this.noteItemBuff(res, next.spell, item, w) : castConfirmed(res, next.spell.name);
      const cat = next.spell.category;
      if (ok) {
        this.buffMisses.delete(cat);
        const at = this.now();
        const prev = this.buffLanded.get(cat);
        // A higher level than the last is no repeat: Focus III, IV and V go on within seconds as each raises your casting.
        this.buffLanded.set(cat, { at, power: next.spell.power, quick: prev && at - prev.at < RECAST_HOLD_WINDOW_MS ? prev.quick + (next.spell.power <= prev.power ? 1 : 0) : 0 });
        this.rebuffed?.();
      } else {
        // Waiting for mana counts too, over more tries (each waits up to 3 s, so ten are about the 30 s mana hold): uncounted,
        // a buff whose mana never came back held the routine at it (the switch to magic mode, the wait, the weapon back for
        // the fight) for good.
        const m = this.buffMisses.get(cat) ?? { n: 0, until: 0 };
        m.n++;
        const forMana = res.message.startsWith(MANA_WAIT);
        // Refused for mana that should have paid (a poor Mana Conversion roll): only one that stands for mana waits on it.
        if ((forMana || NOT_ENOUGH_MANA.test(res.message)) && !stands()) this.buffManaRest = this.now() + MANA_REST_MS;
        if (m.n >= (forMana ? BUFF_MANA_TRIES : BUFF_TRIES)) { m.n = 0; m.until = this.now() + 60_000; }
        this.buffMisses.set(cat, m);
      }
      return res;
    } };
  }
  /**
   * What a combat cast's reply says about its target (targetTracker.ts): "invalid target" blacklists it
   * at once. No result (no answer, or only "Your missile attack hit the environment.": a bolt the world
   * stopped) is a miss, as VTank's result timeout is; no answer at all is also a silent cast (the ghost
   * count). Any answer clears the silence; a cast that went on, or a bolt's damage line, clears the
   * misses. A cast the client never sent (no line of fire, the target gone) is no attempt.
   */
  private noteCastAt(guid: number, name: string, health: number | undefined, res: AgentResult, spellName: string, ts: TrackerSettings): void {
    // A cast that went out and the server showed no sign of (AgentApi: serverSilent) is an attempt with no answer;
    // the lines under it are others' (what was said meanwhile), not its reply.
    const lines = res.serverSilent ? [] : castReplyLines(res);
    if (lines.some((l) => INVALID_TARGET.test(l))) { this.notices.push(this.targets.invalid(guid, name, ts)); return; }
    if (!res.ok && !lines.length && !res.serverSilent) return;
    // A bolt that went out and did nothing the server told of (its words and mana are the only lines), or a target the
    // server can't find: an attempt with no result, VTank's miss, though something was said.
    if (res.boltNoHit || (!res.ok && lines.some((l) => TARGET_MISSING.test(l)))) {
      this.targets.answered(guid);
      const n = this.targets.miss(guid, name, ts, res.boltDead === true);
      if (n) this.notices.push(n);
      return;
    }
    if (lines.length) this.targets.answered(guid);
    else {
      const ghost = this.targets.silent(guid, name, health, ts);
      if (ghost) this.notices.push(ghost);
    }
    if (castConfirmed(res, spellName) || lines.some((l) => blowPoints(l, name) !== null)) { this.targets.reached(guid); return; }
    if (lines.some((l) => /resists your spell/i.test(l))) { this.targets.reached(guid); return; } // it got there
    if (lines.some((l) => !HIT_ENVIRONMENT.test(l))) return; // answered: a fizzle is no miss
    const miss = this.targets.miss(guid, name, ts);
    if (miss) this.notices.push(miss);
  }

  /**
   * VirindiTank's RandomHelperBuffs (facts from MOSS RandomHelperRule): now and then, one random
   * beneficial spell on one random player within 18 m (never you). The spell is drawn from Endurance,
   * Regeneration, Rejuvenation, Armor and the seven Protection Other families (up to 100 draws), at the
   * best level you can cast; the families come from the era's own SpellTable by their level-I names,
   * so an era without one simply never draws it. A cast sent starts RandomHelperIntervalSeconds before
   * the next; a draw that found nothing, or a switch to magic mode, doesn't. VTank's last rule: the
   * routine engine asks after everything else, the route included.
   */
  helperStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null { return this.api.readScope(() => this.helperStepRead(p, settings)); }
  private helperStepRead(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>): VtStep | null {
    p = this.resolved(p);
    if (!opt(settings, 'RandomHelperBuffs') || this.now() < this.helperUntil || this.now() < this.noMagicUntil) return null;
    const table = this.api.spellTableData();
    const snap = this.api.look({ radius: HELPER_RANGE, max: 40 });
    const me = snap.me;
    if (!table || !me) return null;
    const players = snap.nearby.filter((o) => o.kind === 'player' && o.guid !== me.guid && straightDist(o) < HELPER_RANGE);
    if (!players.length) return null;
    const target = players[Math.min(players.length - 1, Math.floor(this.random() * players.length))];
    const families: Array<{ category: number; school: number }> = [];
    for (const name of HELPER_SPELLS) {
      for (const s of table.spells.values()) if (s.name === name) { families.push({ category: s.category, school: s.school }); break; }
    }
    if (!families.length) return null;
    const known = this.spells(p.vtank.excludedScarabs);
    const skills = this.skills();
    const threshold = Number(opt(settings, 'SpellDiffExcessThreshold-Buff')) || 0;
    const SCHOOL: Record<number, string> = { 1: 'War Magic', 2: 'Life Magic', 3: 'Item Enchantment', 4: 'Creature Enchantment', 5: 'Void Magic' };
    for (let draw = 0; draw < 100; draw++) {
      const f = families[Math.min(families.length - 1, Math.floor(this.random() * families.length))];
      const skill = skills.find((k) => k.name.toLowerCase() === (SCHOOL[f.school] ?? '').toLowerCase());
      if (!skill || skill.training === 'untrained') continue;
      const best = known.filter((s) => s.category === f.category && !s.self && s.school === SCHOOL[f.school] && s.power + threshold <= skill.buffed).sort((a, b) => b.power - a.power)[0];
      if (!best) continue;
      if (me.combatMode !== 'magic') return this.toMagic(p, `helper: ${best.name} on ${target.name}: switching to magic mode to cast`);
      return { label: `helper: ${best.name} on ${target.name}`, run: async () => {
        this.helperUntil = this.now() + Math.max(0, Number(opt(settings, 'RandomHelperIntervalSeconds')) || 0) * 1000;
        this.castSpent(settings);
        return this.cast(best.id, target.guid);
      } };
    }
    return null;
  }

  /**
   * The tabs with what a `.usd` kept by id named from what you carry and the spell table
   * (vtankUsd.ts resolveVtankIds; an import without the client keeps object and spell ids).
   */
  private resolved(p: RoutineProfile & { vtank: VtankProfileData }): RoutineProfile & { vtank: VtankProfileData } {
    // One read of the pack for all the names (an imported .usd's monster rows each name a weapon by id: ~80 rows read and
    // copied the whole inventory each, every step; PERF.routine-standby-upkeep). The first carried item with the id, as find.
    let names: Map<number, string> | null = null;
    const v = resolveVtankIds(p.vtank, {
      objectName: (guid) => {
        if (!names) { names = new Map(); for (const i of this.api.inventory()) if (!names.has(i.guid >>> 0)) names.set(i.guid >>> 0, i.name); }
        return names.get(guid >>> 0);
      },
      spellName: (id) => this.api.spellTableData()?.spells.get(id)?.name,
    });
    return v === p.vtank ? p : { ...p, vtank: v };
  }

  /** UtilityBelt cast sharing: another client's debuff, on its target, as if this macro had cast it. */
  private takeSharedCasts(net: UbNet): void {
    const table = this.api.spellTableData();
    for (const c of net.takeCasts()) {
      const category = table?.spells.get(c.spellId)?.category;
      if (category === undefined || c.durationMs <= 0) continue;
      this.castLog.push({ guid: c.target >>> 0, category, at: this.now(), duration: c.durationMs / 1000 });
    }
    if (this.castLog.length > 200) this.castLog.splice(0, this.castLog.length - 200);
  }

  /**
   * UtilityBelt vital sharing: your other clients near you, with the vitals they sent, join the
   * Helper's fellows (VTank heals them though they aren't in your fellowship). Matched by name to a
   * player in view, for their object id and distance.
   */
  private withNetFellows(fellows: HelperTarget[], nearby: Array<{ guid: number; name: string; kind: string; dist: number; dz: number }>, myGuid: number, net: UbNet | null): HelperTarget[] {
    const shared = net?.vitalSharing ? net.sharedVitals() : [];
    if (!shared.length) return fellows;
    const out = [...fellows];
    for (const s of shared) {
      const o = nearby.find((x) => x.kind === 'player' && x.guid !== myGuid && x.name.toLowerCase() === s.name.toLowerCase());
      if (!o || out.some((f) => f.guid === o.guid)) continue;
      out.push({ guid: o.guid, name: o.name, distance: straightDist(o), health: { ...s.vitals.health }, stamina: { ...s.vitals.stamina }, mana: { ...s.vitals.mana } });
    }
    return out;
  }

  /** Buff families whose casts didn't take, by category: misses in a row, and when it may be tried again. */
  private buffMisses = new Map<number, { n: number; until: number }>();
  /** When (ms) the server last confirmed a buff of each family landed, and how many landings in a row came within RECAST_HOLD_WINDOW_MS of the one before (the recast hold). */
  private buffLanded = new Map<number, { at: number; power: number; quick: number }>();
  /** Until when (ms) the buffs rest for want of mana; lifted once your mana pays for all that is due. */
  private buffManaRest = 0;
  /** How long (ms) this round of buffs has stood for mana in all (MANA_STAND_MS at most), and whether the log was told it carries on without. */
  private manaStood = 0;
  private manaShortSaid = false;
  /** No standing for mana at this decision: something is on you or coming, or you are walking by hand. */
  private pressed = false;

  /** BuffCastRecast: until when (ms) the other buffs' threshold is raised after a buff cast. */
  private recastUntil = -Infinity;
  /** Buff items and their spell families held back after a use, until (ms); shared cooldowns this macro started, by id. */
  private itemHeld = new Map<string, number>();
  /** Whether an item (`i<guid>`) or a family (`c<category>`) is held now. */
  private itemHeldNow(key: string): boolean { return (this.itemHeld.get(key) ?? 0) > this.now(); }
  private cooldownUntil = new Map<number, number>();

  /**
   * Every buff cast: arms BuffCastRecast, and with FastCastBuffs walks backwards while a quick buff is
   * cast (VTank 1.0: "Moves you backwards during casting").
   */
  /** The family's Self spell name without its level ("Shield Mastery Self"), from the spell table; else the Other name with Self for Other. */
  private selfVersionName(other: PlanSpell): string {
    const t = this.api.spellTableData();
    const self = t ? [...t.spells.values()].filter((r) => r.category === other.category && (r.bitfield & SPELL_FLAG_SELF_TARGETED) !== 0).sort((a, b) => a.power - b.power)[0] : undefined;
    const name = self?.name ?? other.name.replace(/\bOther\b/, 'Self');
    return name.replace(/\s+(?:[IVX]+|[1-8])$/, '');
  }

  private async castBuff(spell: PlanSpell, target: number | 'self', settings: Record<string, string | number | boolean>): Promise<AgentResult> {
    this.recastUntil = this.now() + Math.max(0, Number(opt(settings, 'BuffCastRecastReset_Seconds')) || 0) * 1000;
    const row = this.api.spellTableData()?.spells.get(spell.id);
    const fast = opt(settings, 'FastCastBuffs') === true && !!row && isQuickBuff(row);
    if (fast) this.api.holdMove('backward', true);
    try { return await this.cast(spell.id, target); } finally { if (fast) this.api.holdMove('backward', false); }
  }

  /** A caster item's own spell on you or a fellow; with JumpOutWandCasting a jump follows 0.2 s later to cut the cast short. */
  private useCaster(guid: number, target: number | 'self', settings: Record<string, string | number | boolean>): AgentResult {
    const res = this.api.useOn(guid, target);
    if (res.ok && opt(settings, 'JumpOutWandCasting') === true) setTimeout(() => this.api.jump({ holdMs: 50 }), 200);
    return res;
  }

  /** VTank's buff items (buffItems.ts): a gem, food or potion whose spell is due, used from the pack. */
  private buffItemStep(p: RoutineProfile & { vtank: VtankProfileData }, settings: Record<string, string | number | boolean>, idle: boolean, skills: PlanSkill[], level: number): VtStep | null {
    const table = this.api.spellTableData();
    if (!table || opt(settings, 'EnableBuffing') !== true) return null;
    const t = this.now();
    for (const [k, until] of this.itemHeld) if (until <= t) this.itemHeld.delete(k);
    // A .usd's GemFoodItems when imported (vtankUsd.ts), else VTank's default profile's.
    const listed = [...(p.vtank.gemFood?.map((g) => g.name) ?? VT_GEM_FOOD_ITEMS), ...p.vtank.consumables];
    const base = idle && opt(settings, 'IdleBuffTopoff') === true ? Number(opt(settings, 'IdleBuffTopoffTimeSeconds')) : Number(opt(settings, 'RebuffTimeRemainingSeconds'));
    const pick = planBuffItem({
      items: this.items(listed), listed, spellTable: table, active: this.api.activeSpellsNow(), skills, level,
      threshold: rebuffThreshold(base, t < this.recastUntil, Number(opt(settings, 'BuffCastRecast_Seconds')) || 0),
      inFellowship: !!this.api.fellowshipInfo(),
      cooldownLeft: (id) => Math.max(this.api.cooldownRemaining(id), ((this.cooldownUntil.get(id) ?? 0) - t) / 1000),
      heldBack: (guid, category) => this.itemHeld.has(`i${guid}`) || this.itemHeld.has(`c${category}`),
    });
    if (!pick) return null;
    return { label: `buff item: ${pick.why}`, run: async () => {
      const res = await this.api.use(pick.item.guid);
      // The effect shows a moment after the use: the item and its family wait 5 s, or 30 s when it was refused.
      const until = this.now() + (res.ok ? 5_000 : VtMacro.REFUSED_RETRY_MS);
      this.itemHeld.set(`i${pick.item.guid}`, until);
      this.itemHeld.set(`c${pick.spell.category}`, until);
      const cd = itemCooldown(pick.item);
      if (res.ok && cd) this.cooldownUntil.set(cd.id, this.now() + cd.seconds * 1000);
      return res;
    } };
  }

  /** Seconds left on a family's enchantment on you at least as strong as `power` (the longest one), or null when none is seen. */
  private familyRemaining(category: number, power: number): number | null {
    let best: number | null = null;
    for (const e of this.api.activeSpellsNow()) {
      if (e.category !== category || (e.power !== undefined && e.power < power)) continue;
      if (best === null || e.remaining > best) best = e.remaining;
    }
    return best;
  }
}

/**
 * Whether the pack can pay for a spell's components (`AgentHost.spellComponents`: the formula the server
 * charges, personalized, or scarabs and tapers with foci), counted as the server counts them: each
 * component as many times as the formula names it, against every carried stack of that name (ACE
 * SpellFormula.GetRequiredComps + Player.GetNumInventoryItemsOfWCID). A stack may be named in the
 * plural ("Prismatic Tapers"), so names compare without a trailing "s".
 */
export function componentPurse(inventory: Array<{ name: string; stack?: number; where?: string }>): (components: string[]) => boolean {
  return purseOf(componentCounts(inventory));
}
/** The same over a pack already counted. */
function purseOf(have: ReadonlyMap<string, number>): (components: string[]) => boolean {
  return (components) => {
    const need = new Map<string, number>();
    for (const c of components) { const k = componentKey(c); need.set(k, (need.get(k) ?? 0) + 1); }
    for (const [k, n] of need) if ((have.get(k) ?? 0) < n) return false;
    return true;
  };
}

/** The blacklist and ghost options, as the target tracker reads them. */
function trackerSettings(settings: Record<string, string | number | boolean>): TrackerSettings {
  const n = (name: string): number => Number(opt(settings, name)) || 0;
  return {
    BlacklistMonsterAttemptCount: n('BlacklistMonsterAttemptCount'), BlacklistMonsterTimeoutSeconds: n('BlacklistMonsterTimeoutSeconds'),
    DeleteGhostMonsters: opt(settings, 'DeleteGhostMonsters') === true, GhostMonsterSpellAttemptCount: n('GhostMonsterSpellAttemptCount'),
    DeleteGhostMonstersByHPTracker: opt(settings, 'DeleteGhostMonstersByHPTracker') === true, GhostDeleteHPTrackerSeconds: n('GhostDeleteHPTrackerSeconds'),
  };
}

/** RandomHelperBuffs: how near a player must be (metres), and its spells by their level-I names (MOSS RandomHelperRule). */
const HELPER_RANGE = 18;
export const HELPER_SPELLS = [
  'Endurance Other I', 'Regeneration Other I', 'Rejuvenation Other I', 'Armor Other I', 'Blade Protection Other I', 'Bludgeoning Protection Other I',
  'Cold Protection Other I', 'Fire Protection Other I', 'Lightning Protection Other I', 'Piercing Protection Other I', 'Acid Protection Other I',
];

/** Casts at one family in a Force Buff round before it is given up on (a fizzle, no mana, no components). */
const FORCE_TRIES = 3;
/** Casts in a row at a due buff that don't take before it rests for a minute. */
const BUFF_TRIES = 3;
/** A buff's casts that waited for mana (MANA_WAIT) before it, too, rests a minute. */
const BUFF_MANA_TRIES = 10;
/** The most a round of buffs stands for mana, all its waits together, and how long the buffs rest once it won't stand (ms). */
const MANA_STAND_MS = 120_000, MANA_REST_MS = 60_000;
/** A buff that landed twice this close together (ms) and is due again within as long of the second is held, not recast (buffStep). */
const RECAST_HOLD_WINDOW_MS = 30_000;
/** How long (ms) such a family rests before it is tried again. */
const RECAST_HOLD_MS = 120_000;

/** Whether a recast landed: the family's enchantment is on now and longer than before the cast (or new). */
function landed(before: number | null, after: number | null): boolean {
  if (after === null) return false;
  if (before === null) return true;
  return after > before + 1;
}

/** VirindiTank's DefaultMeleeAttackHeight (1 High, 2 Medium, 3 Low) as the combat bar's height. */
export function vtAttackHeight(settings: Record<string, string | number | boolean>): 'high' | 'medium' | 'low' {
  const v = Number(settings.DefaultMeleeAttackHeight);
  return v === 1 ? 'high' : v === 3 ? 'low' : 'medium';
}
