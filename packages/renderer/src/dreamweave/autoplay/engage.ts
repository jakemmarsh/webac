/**
 * DreamWeave fork, auto-play: the engage rule (owner rulings 2026-12-01).
 *
 * A monster is a target only within the range of the fight style in use AND with a clear line of fire to it:
 *  - melee: 10 m;
 *  - missile: 0.9 x the wielded launcher's max range (ACE GetMaxMissileRange of its appraised MaximumVelocity);
 *  - magic: 0.9 x the range of the war / void attack spell (the spell examine's Range, AgentSpell.range);
 *  - a max range the client does not know (no appraisal, no ranged spell): 10 m.
 * Line of fire is the client's bolt path (ServerObjectManager.lineOfFire: walls, dungeon cells, outdoor statics and
 * terrain; creatures left out). An unknown line (null) is NOT engageable, and neither is anything with a pet owner.
 * The filter is the routine engine's targetFilter, so a refused monster is neither fought nor walked toward.
 */
import { getMaxMissileRange } from '@ac/shared';

export const MELEE_ENGAGE_M = 10;
export const RANGED_ENGAGE_FRACTION = 0.9;
/** How long one guid's line-of-fire and pet-owner answer is reused. */
export const ENGAGE_CACHE_MS = 250;

export type FightStyle = 'melee' | 'missile' | 'magic';

export function engageRange(style: FightStyle, weaponMaxRangeM: number | null): number {
  if (style === 'melee') return MELEE_ENGAGE_M;
  if (weaponMaxRangeM === null || !Number.isFinite(weaponMaxRangeM) || weaponMaxRangeM <= 0) return MELEE_ENGAGE_M;
  return RANGED_ENGAGE_FRACTION * weaponMaxRangeM;
}

export interface EngageFilterDeps {
  /** The straight bolt line to `guid` (null: the client cannot say). */
  lineOfFire(guid: number): { blockedAt: number | null } | null;
  /** The creature's PetOwner (0: none). */
  petOwner(guid: number): number;
  now(): number;
  /** The engage range of the style and weapon in use now (metres). */
  rangeM(): number;
}

export function createEngageFilter(deps: EngageFilterDeps): (o: { guid: number; dist: number }) => boolean {
  const cache = new Map<number, { at: number; open: boolean }>();
  return (o) => {
    if (!(o.dist <= deps.rangeM())) return false;
    const t = deps.now();
    let hit = cache.get(o.guid);
    if (!hit || t - hit.at >= ENGAGE_CACHE_MS || t < hit.at) {
      if (cache.size > 256) for (const [g, e] of cache) if (t - e.at >= ENGAGE_CACHE_MS) cache.delete(g);
      const line = deps.lineOfFire(o.guid);
      hit = { at: t, open: deps.petOwner(o.guid) === 0 && line !== null && line.blockedAt === null };
      cache.set(o.guid, hit);
    }
    return hit.open;
  };
}

/** What the range helpers read of a carried or wielded object (AgentItem fields). */
export interface EngageItem { guid: number; itemType?: number; where?: string; slot?: string }
/** What they read of a known spell (AgentSpell fields). */
export interface EngageSpell { school: string; projectile?: boolean; self?: boolean; range?: number }

const IT_MISSILE = 0x100, IT_CASTER = 0x8000;
const isLauncher = (i: EngageItem): boolean => ((i.itemType ?? 0) & IT_MISSILE) !== 0 && !/ammo/i.test(i.slot ?? '');
const isCaster = (i: EngageItem): boolean => ((i.itemType ?? 0) & IT_CASTER) !== 0;

/**
 * The war / void attack spells' reach: the largest Range among the known War and Void projectile spells cast at a
 * target. The macro picks the spell per monster (combatPlan planCombat); the client does not expose that pick, so this
 * is the reach of the longest-reaching one it could pick. Null: none known with a range.
 */
export function attackSpellRangeM(spells: Iterable<EngageSpell>): number | null {
  let best: number | null = null;
  for (const s of spells) {
    if (!s.projectile || s.self || !/^(war|void)/i.test(s.school)) continue;
    if (s.range === undefined || !(s.range > 0)) continue;
    if (best === null || s.range > best) best = s.range;
  }
  return best;
}

export interface EngageRangeInput {
  items: Iterable<EngageItem>;
  /** A launcher's max range (metres) from its appraisal; null when not known. */
  launcherMaxRangeM(guid: number): number | null;
  spells: Iterable<EngageSpell>;
}

/** The engage range of what is wielded now: a launcher shoots, a caster casts, anything else (or nothing) is melee. */
export function currentEngageRangeM(input: EngageRangeInput): number {
  const wielded = [...input.items].filter((i) => i.where === 'equipped');
  const launcher = wielded.find(isLauncher);
  if (launcher) return engageRange('missile', input.launcherMaxRangeM(launcher.guid));
  if (wielded.some(isCaster)) return engageRange('magic', attackSpellRangeM(input.spells));
  return engageRange('melee', null);
}

/** The largest engage range the loadout's listed items (`ids`) can produce, each by its own style; at least melee's. */
export function loadoutEngageMaxM(input: EngageRangeInput & { ids: Iterable<number> }): number {
  const byGuid = new Map([...input.items].map((i) => [i.guid >>> 0, i]));
  let best = MELEE_ENGAGE_M;
  for (const id of input.ids) {
    const it = byGuid.get(id >>> 0);
    if (!it) continue;
    const r = isLauncher(it) ? engageRange('missile', input.launcherMaxRangeM(it.guid))
      : isCaster(it) ? engageRange('magic', attackSpellRangeM(input.spells)) : MELEE_ENGAGE_M;
    if (r > best) best = r;
  }
  return best;
}

/**
 * The range inputs as the agent API reads them (main.ts): carried and wielded items; a launcher's max range from its
 * appraised MaximumVelocity (AgentHost.appraisalData maxVelocity, ACE GetMaxMissileRange), null while not appraised;
 * the known spells with their examine Range (AgentSpell.range).
 */
export function agentRangeInput(a: {
  inventory(): EngageItem[];
  itemData(guid: number): { maxVelocity?: number } | null;
  spells(filter?: string, max?: number): EngageSpell[];
}): EngageRangeInput {
  return {
    items: a.inventory(),
    launcherMaxRangeM: (guid) => { const v = a.itemData(guid)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); },
    spells: a.spells('', 1000),
  };
}

/** `fn`'s answer, reused for `ms` (the range of the style in use is asked once per monster per step). */
export function cachedFor<T>(ms: number, now: () => number, fn: () => T): () => T {
  let at = -Infinity;
  let value: T;
  return () => {
    const t = now();
    if (t - at >= ms || t < at) { value = fn(); at = t; }
    return value;
  };
}
