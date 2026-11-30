/**
 * The creator has no starting-town picker: every new character starts in Holtburg, looked up BY NAME in the
 * catalog's start areas (the index is the dat's StarterAreas order, which the catalog publishes, not a constant here).
 *
 * ACE does not validate the chosen start area against the heritage: PlayerFactory.Create indexes
 * `StarterAreas[(int)startArea]` directly (no bounds or heritage check). The restriction below is the catalog's own
 * rule (heritage `primary_start_areas` / `secondary_start_areas`, which ChargenPresetValidator enforces on presets),
 * kept here so the creator never sends a town the catalog does not offer that heritage (the Olthoi start in their lair).
 */
import type { ChargenCatalog } from '../../onboarding/catalog.js';
import { heritageOf } from '../../onboarding/catalog.js';
import { startAreasFor } from '../../onboarding/creatorState.js';

export const DEFAULT_TOWN = 'Holtburg';

export interface StartAreaChoice {
  index: number;
  /** The town's name as the catalog lists it (never a stand-in). */
  name: string;
  /** True when Holtburg was not usable and the heritage's first primary area was used instead. */
  fellBack: boolean;
}

export function townIndex(catalog: ChargenCatalog, town = DEFAULT_TOWN): number | null {
  const want = town.toLowerCase();
  return catalog.rules.start_areas.find((a) => a.name.toLowerCase() === want)?.index ?? null;
}

const listed = (catalog: ChargenCatalog, index: number): { index: number; name: string } | undefined =>
  catalog.rules.start_areas.find((a) => a.index === index);

/**
 * The start area to send for `heritageId`: Holtburg when the catalog lists it and the heritage may start there,
 * else the heritage's first primary start area (then its first allowed one), logging a warning. Only an index the
 * catalog's `start_areas` lists is ever returned; when there is none, null (the creator then blocks Create: an
 * index the catalog does not name is not sent, and 0 is not assumed).
 *
 * Holtburg-always is an owner ruling: there is no town picker, and a preset's own fixed `start_area` is ignored on
 * purpose (see `syncStartArea` in creatorView.ts).
 */
export function startAreaFor(catalog: ChargenCatalog, heritageId: number, warn: (msg: string) => void = (m) => console.warn(m)): StartAreaChoice | null {
  const h = heritageOf(catalog, heritageId);
  const allowed = h ? startAreasFor(h) : [];
  const town = townIndex(catalog);
  if (town !== null && allowed.includes(town)) return { index: town, name: listed(catalog, town)!.name, fellBack: false };
  const fallback = [...(h?.primary_start_areas ?? []), ...allowed].map((i) => listed(catalog, i)).find((a) => !!a);
  if (!fallback) {
    warn(`[DreamWeave] heritage ${heritageId} has no start area the catalog lists; Create is blocked`);
    return null;
  }
  warn(town === null
    ? `[DreamWeave] the catalog has no "${DEFAULT_TOWN}" start area; using start area ${fallback.index} for heritage ${heritageId}`
    : `[DreamWeave] heritage ${heritageId} may not start in ${DEFAULT_TOWN}; using start area ${fallback.index}`);
  return { index: fallback.index, name: fallback.name, fellBack: true };
}
