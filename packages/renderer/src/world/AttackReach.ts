/**
 * How far off an attacker can stand: one rule for the agent's attacker matching (agent/AgentApi.ts attackerOf) and the
 * `attacker_far` telemetry (ServerObjectManager.attackerCensus). A swing lands from beside you, a missile from where its
 * shooter stands, and both read alike in the hit and evade lines ({@link shootsFromAfar}).
 *
 * {@link drawnBehind} is telemetry only (BUG.charging-monster-stops-50m, 2026-12-26). A creature chasing the player runs on the client's own MoveTo between the server's placements. With none coming,
 * retail's ConstraintManager (0x00556180, constrained by 0x00453fd0) slows it from 10 m of travel and stops it by 50 m
 * (5 / 20 m indoors), so it stands drawn far off while the server has it beside the player, hitting. Reproduced on a
 * local server with the placements dropped; no live server has been shown to send that few, which is what the telemetry
 * is for.
 */
import { MISSILE_READY_STYLES } from '../controllers/CombatModeChange.js';
import { SENT_PLACE_MS, type SentPlace } from './SentPlaces.js';

/** A swing (hit, miss, evade) by an ordinary body lands from within this (m, centre to centre, with room for lag); a bigger one's: {@link swingReach}. */
export const MELEE_REACH_M = 8;
/**
 * A body this wide (Setup radius × scale, m) is within MELEE_REACH_M's room. ACE measures a swing between the two bodies'
 * cylinders (Monster_Navigation.GetDistanceToTarget), so a wider one's centre stands that much farther off: about 92% of the
 * world DB's creatures are no wider, a Tremendous Monouga is 9.9 m.
 */
export const ORDINARY_BODY_M = 1.5;
/** No body counts as wider than this (m): four do (an idol, a stone, a cloud, and a Colossal Monouga of 198 m). */
export const WIDEST_BODY_M = 10;
/** ACE Creature_Missile.MissileRangeCap: 85 yards (85 / 1.094 m), the farthest any monster shoots. */
export const MISSILE_REACH_M = 78;
/** A storey: no swing reaches this far up or down (m). */
export const STOREY_M = 4;
/** A chase's last aim still counts this long (ms): every swing cancels the MoveTo. */
export const AIM_MEMORY_MS = 20_000;
/** A swing motion that sticks the creature to the player says it is on them for this long (ms): one or two attack delays. */
export const SWING_MEMORY_MS = 5_000;
/** No placement for this long (ms) is an old one: a server that places its movers does so several times a second. */
export const STALE_PLACE_MS = 3_000;
/** Drawn at least this far (m) from the server's last place: it ran on by itself. One held at that place by a wall has not. */
export const STRAYED_M = 3;
/** The fastest run (m/s): RunAnimSpeed 4.0 at the run rate's 4.5 cap (ACE MovementSystem.GetRunRate). */
export const MAX_RUN_MPS = 18;

/** An aim at someone else this fresh (ms) says the shot was theirs: every server turns a shooter to its target before a shot. */
export const OTHER_TARGET_MS = 5_000;

/**
 * Whether a motion style (MotionStance, the whole id) is one a missile is loosed from: retail's own list
 * (PlayerInReadyPosition @ 0x0056b820: bow, crossbow, sling, thrown weapon, atlatl, thrown shield), the same ids in all
 * three eras. BowNoAmmo 0xe8 and CrossBowNoAmmo 0xe9 are not on it: nothing can be shot from them, retail's list leaves
 * them out, and no server we have the source of (ACE, ClassicACE, GDL's Seedsow and ClassicDereth, AC1999) puts a creature
 * in one.
 */
export function isMissileStyle(style: number | undefined): boolean { return !!style && MISSILE_READY_STYLES.has(style >>> 0); }

/** What tells a creature that shoots or throws from one that only swings. */
export interface ShooterSigns {
  /** The server's last motion style for it. */
  style?: number;
  /** It wields an ItemType MissileWeapon now. A thrower does so only between its reload and its throw. */
  holdsMissile: boolean;
  /** Its server TurnTo at you runs now. Its next motion cancels that, within milliseconds. */
  turnedAtYou: boolean;
  /** Whom its last server MoveTo / TurnTo was at, and how long ago. */
  lastAim?: { you: boolean; agoMs: number } | null;
}

/**
 * Whether a blow of its can come from missile range. BUG.agent-thrower-between-throws (2026-12-26): a Gotrok Tiatus stood
 * at 22 m throwing rocks, holding nothing and turned to nobody each time its line came, and read as an attacker nobody
 * could see while the routine left it alone. Its style stays ThrownWeaponCombat from the first throw to the last, and
 * changes when it takes to its fists (ACE Monster_Missile.SwitchToMeleeAttack).
 */
export function shootsFromAfar(s: ShooterSigns): boolean {
  if (s.turnedAtYou) return true;
  if (!s.holdsMissile && !isMissileStyle(s.style)) return false;
  return !(s.lastAim && !s.lastAim.you && s.lastAim.agoMs < OTHER_TARGET_MS);
}

/** What a body adds to a reach for being wider than an ordinary one (m). */
export function extraBody(radius: number | undefined): number {
  return Math.max(0, Math.min(radius ?? 0, WIDEST_BODY_M) - ORDINARY_BODY_M);
}
/** How far from the player's centre a swinger's can be (m). */
export function swingReach(radius: number | undefined): number { return MELEE_REACH_M + extraBody(radius); }

/** A place, metres: x east, y north, z up. */
export interface Spot { x: number; y: number; z: number }
/**
 * Whether a creature's swing can land on the player from where it stands, and how far off that is. `drawn`: from beside
 * where they are drawn. `sent`: not there, but beside a place the server was lately told they are at ({@link SentPlace}):
 * it judges a swing against that, and a runner is drawn well ahead of it. Null: neither. A swing
 * reaches nobody a storey up or down.
 */
export function swingFrom(mob: Spot & { radius?: number }, player: Spot, sent: readonly SentPlace[]): { from: 'drawn' | 'sent'; dist: number } | null {
  const reach = swingReach(mob.radius);
  const to = (p: Spot): number => {
    const d = Math.hypot(mob.x - p.x, mob.y - p.y, mob.z - p.z);
    return d <= reach && Math.abs(mob.z - p.z) < STOREY_M ? d : Infinity;
  };
  const drawn = to(player);
  if (drawn !== Infinity) return { from: 'drawn', dist: drawn };
  const dist = Math.min(...sent.filter((p) => p.agoMs <= SENT_PLACE_MS).map(to), Infinity);
  return dist === Infinity ? null : { from: 'sent', dist };
}

/** What the client knows of where a creature is and what it is doing, measured to the player. */
export interface ChaserPlacing {
  /** Drawn this far off (m, heights and all). */
  drawn: number;
  /** The server's last place for it: how far off (m), and how long ago it was sent (ms). Null: never placed. */
  server: number | null;
  placedAgoMs: number | null;
  /** From the server's last place to where it is drawn (m). */
  strayed: number;
  /** Its ConstraintManager's figures (m), when constrained. */
  constraint: { offset: number; start: number; max: number } | null;
  /** Since its last motion with StickToObject at the player (ms; ACE Monster_Melee sets it on melee swings only). */
  swungAgoMs: number | null;
  /** Since a MoveTo at the player last ran (ms; 0 = running). Null: none, or it last aimed at something else. */
  aimAgoMs: number | null;
}

/**
 * `swung`: the server's own motion had it swing at the player lately. `held`: aimed at the player, and slowed or stopped
 * by its constraint. `stale`: aimed at the player, and not placed for a while.
 */
export type BehindEvidence = 'swung' | 'held' | 'stale';

/** Why a creature drawn out of a swing's `reach` is likely beside the player on the server; null when nothing says so. */
export function drawnBehind(p: ChaserPlacing, reach = MELEE_REACH_M): BehindEvidence | null {
  if (p.drawn <= reach || p.server === null || p.placedAgoMs === null) return null;
  if (p.swungAgoMs !== null && p.swungAgoMs <= SWING_MEMORY_MS) {
    // Unless the server has placed it out of reach since that swing.
    return p.placedAgoMs < p.swungAgoMs && p.server > reach ? null : 'swung';
  }
  if (p.aimAgoMs === null || p.aimAgoMs > AIM_MEMORY_MS || p.strayed < STRAYED_M) return null;
  // It could not have run here from there yet.
  if (p.server - (p.placedAgoMs / 1000) * MAX_RUN_MPS > reach) return null;
  if (p.constraint && p.constraint.offset > p.constraint.start) return 'held';
  return p.placedAgoMs >= STALE_PLACE_MS ? 'stale' : null;
}

const RANK: Record<BehindEvidence, number> = { swung: 0, held: 1, stale: 2 };
/** Sort order of the evidence, strongest first; none last. */
export function behindRank(e: BehindEvidence | null): number { return e === null ? 3 : RANK[e]; }
