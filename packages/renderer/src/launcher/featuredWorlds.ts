/**
 * UX.launcher-simple-select (prototype): the launcher's short "where to play"
 * view. A newcomer sees one world per kind of game instead of the whole
 * directory; the full list is one click away.
 *
 * A rule picks each world, not a hand-kept list: in each group, the busiest
 * world a new player can enter straight away (listed, online, enterable from
 * webAC, no register-first step, no webAC limit warning).
 */
import { worldEnterBlock, type World } from './worldDirectory.js';
import { worldKeyOf } from './launcherStorage.js';

export type FeaturedKey = 'eor' | 'ac1999' | 'dm' | 'pvp';

export interface FeaturedSlot {
  key: FeaturedKey;
  /** The kind of game, in plain words (the row's first line). */
  title: string;
  /** Two lines of the details box, for somebody who has never heard the era names. */
  blurb: string;
  world: World;
}

/** Fixed order: the most complete game first, PvP last. */
export const FEATURED_GROUPS: readonly { key: FeaturedKey; title: string; blurb: string }[] = [
  { key: 'eor', title: 'Full game', blurb: 'The game as it closed in 2017, with every update. The best first stop.' },
  { key: 'ac1999', title: 'Original 1999', blurb: 'The game as it launched in 1999, before any of the later changes.' },
  { key: 'dm', title: 'Dark Majesty', blurb: 'The game around its 2001 expansion. Slower, harder, old-school.' },
  { key: 'pvp', title: 'PvP', blurb: 'Any player can attack any other. Expect to be killed.' },
];

/**
 * The short view only replaces a list too long to take in at a glance: more
 * rows than the list box shows without scrolling (320 px / 16 px rows).
 */
export const FEATURED_MIN_LISTED = 21;

/** The group a world competes in (null: a custom ruleset or unknown era, never featured). */
export function featuredGroupOf(w: Pick<World, 'era' | 'type'>): FeaturedKey | null {
  const era = w.era ?? 'eor';
  if ((w.type ?? '').toLowerCase() === 'pvp') return era === 'eor' ? 'pvp' : null;
  if (era === 'eor') return 'eor';
  if (era.startsWith('ac1999')) return 'ac1999';
  if (era.startsWith('classic-dereth')) return 'dm';
  return null;
}

/** A world a newcomer can enter straight away. */
export function featuredEligible(w: World): boolean {
  return w.kind === 'listed' && w.online === true && !w.notAnswering && worldEnterBlock(w) === null
    && !w.registration && !w.registrationUrl && !w.compatWarning;
}

/**
 * One slot per group that has an eligible world, in FEATURED_GROUPS order.
 * `pinned` (group -> worldKeyOf, an earlier answer of this visit) keeps a
 * group's world while it is still eligible, so a row never changes under a
 * player who is typing just because another world's count passed it; a
 * pinned world that went offline, stopped answering or left the list gives
 * its slot to the busiest again.
 */
export function featuredWorlds(worlds: readonly World[], pinned?: ReadonlyMap<FeaturedKey, string>): FeaturedSlot[] {
  const out: FeaturedSlot[] = [];
  for (const g of FEATURED_GROUPS) {
    const eligible = worlds.filter((w) => featuredGroupOf(w) === g.key && featuredEligible(w));
    const pin = pinned?.get(g.key);
    let best: World | null = (pin !== undefined && eligible.find((w) => worldKeyOf(w) === pin)) || null;
    if (!best) {
      // Busiest wins; directory order breaks a tie (and decides among worlds that report no count).
      for (const w of eligible) if (!best || (w.population ?? -1) > (best.population ?? -1)) best = w;
    }
    if (best) out.push({ ...g, world: best });
  }
  return out;
}

/**
 * The short view's new-player line: every featured world makes the account at the first login. Letters and
 * numbers, because GDL and AC1999 create no other names (worldDirectory.autoCreateNameProblem); a name
 * somebody already has is refused as a wrong password, and that refusal's own text says so.
 */
export const FEATURED_NEW_PLAYER_HINT = 'New here? Make up a name (letters and numbers) and a password.';
