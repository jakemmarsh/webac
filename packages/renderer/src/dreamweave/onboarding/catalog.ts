/**
 * DreamWeave onboarding (plan r2 step 8): the character-creation catalog, schema `v: 1`.
 *
 * The catalog is served by ACE (`GET /v1/webclient/chargen`) and proxied by the market site
 * (`GET /api/web/chargen`); the URL comes from the edition config (`chargenCatalogUrl`). The schema is
 * shared by the ACE route, the market proxy, the preset file and this creator (plan r2 invariant 5),
 * so the wire keys stay snake_case here rather than being renamed on the way in.
 *
 * Parsing is defensive: a malformed heritage, gender, skill row or preset is dropped on its own and the
 * rest of the catalog is kept; only a wrong `v` or a missing `rules` block rejects the whole response.
 * Heritages are identified by id, never by name (the dat's names differ from the enum's: id 5 is
 * "Umbraen", id 6 "Gear"). Nothing in here is a dat byte: names, counts, costs and the palette
 * template ids a CharacterCreate carries for clothing colours.
 */

export const CATALOG_VERSION = 1;

/** The server ignores clothing for this heritage (PlayerFactory skips it): the catalog publishes no clothing. */
export const GEAR_KNIGHT_HERITAGE = 6;
/** The server ignores template, attributes, skills and clothing for these (the weenie's defaults apply). */
export const OLTHOI_HERITAGE_IDS: readonly number[] = [12, 13];

export type EditableSkills = 'none' | 'add_trained' | 'full';

export interface ChargenCounts {
  hair_styles: number; hair_colors: number; eye_colors: number; eyes: number; noses: number; mouths: number;
  skin_shades: number; headgear: number; shirts: number; pants: number; footwear: number;
}
export const COUNT_KEYS: readonly (keyof ChargenCounts)[] = [
  'hair_styles', 'hair_colors', 'eye_colors', 'eyes', 'noses', 'mouths', 'skin_shades', 'headgear', 'shirts', 'pants', 'footwear',
];

/** Per garment, indexed by the garment's style index: that style's colour palette template ids, in retail spot order. */
export interface ClothingColorIds { headgear: number[][]; shirts: number[][]; pants: number[][]; footwear: number[][] }
export const GARMENTS: readonly (keyof ClothingColorIds)[] = ['headgear', 'shirts', 'pants', 'footwear'];

export interface ChargenGender { id: number; name: string; counts: ChargenCounts; clothing_color_ids: ClothingColorIds }
export interface ChargenSkillCost { skill: number; trained: number; specialize: number }
export interface ChargenHeritage {
  id: number; name: string; enabled: boolean;
  attribute_credits: number; skill_credits: number;
  primary_start_areas: number[]; secondary_start_areas: number[];
  templates: { index: number; name: string }[];
  genders: ChargenGender[];
  skill_costs: ChargenSkillCost[];
}
export interface ChargenSkill { id: number; name: string; trainable: boolean; specializable: boolean }
export interface ChargenRules {
  attribute_min: number; attribute_max: number; skill_slots: number;
  heritages: ChargenHeritage[]; skills: ChargenSkill[]; start_areas: { index: number; name: string }[];
}
export interface ChargenAttributes { strength: number; endurance: number; coordination: number; quickness: number; focus: number; self: number }
export const ATTRIBUTE_KEYS: readonly (keyof ChargenAttributes)[] = ['strength', 'endurance', 'coordination', 'quickness', 'focus', 'self'];
export interface ChargenPreset {
  id: string; name: string; description: string; art_key: string; order: number;
  /** Only heritage ids present in `rules.heritages` survive parsing. */
  heritages: number[];
  genders: number[];
  template_option: number;
  attributes: ChargenAttributes;
  skills: { specialized: number[]; trained: number[] };
  editable: { attributes: boolean; skills: EditableSkills; appearance: boolean };
  start_area: number | 'choose';
}
export interface ChargenCatalog { v: 1; rules: ChargenRules; presets: ChargenPreset[] }

export type CatalogParse = { ok: true; catalog: ChargenCatalog; dropped: string[] } | { ok: false; error: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isNonNegInt = (v: unknown): v is number => isInt(v) && v >= 0;
const intList = (v: unknown): number[] | null => (Array.isArray(v) && v.every(isInt) ? [...v] : null);

function parseCounts(v: unknown): ChargenCounts | null {
  if (!isObj(v)) return null;
  const out = {} as ChargenCounts;
  for (const k of COUNT_KEYS) {
    if (!isNonNegInt(v[k])) return null;
    out[k] = v[k] as number;
  }
  return out;
}

function parseColorIds(v: unknown): ClothingColorIds | null {
  if (!isObj(v)) return null;
  const out = {} as ClothingColorIds;
  for (const g of GARMENTS) {
    const outer = v[g];
    if (!Array.isArray(outer)) return null;
    const lists: number[][] = [];
    for (const inner of outer) {
      const l = intList(inner);
      if (!l || !l.every((n) => n > 0 && n <= 0xFFFFFFFF)) return null;
      lists.push(l);
    }
    out[g] = lists;
  }
  return out;
}

const GARMENT_COUNT: Readonly<Record<keyof ClothingColorIds, keyof ChargenCounts>> = {
  headgear: 'headgear', shirts: 'shirts', pants: 'pants', footwear: 'footwear',
};

function parseGender(v: unknown): ChargenGender | null {
  if (!isObj(v) || !isInt(v.id) || v.id <= 0 || typeof v.name !== 'string') return null;
  const counts = parseCounts(v.counts);
  const ids = parseColorIds(v.clothing_color_ids);
  if (!counts || !ids) return null;
  // A garment style the colour lists do not cover cannot be sent with a valid colour: offer only the styles both agree on.
  for (const g of GARMENTS) counts[GARMENT_COUNT[g]] = Math.min(counts[GARMENT_COUNT[g]], ids[g].length);
  return { id: v.id, name: v.name, counts, clothing_color_ids: ids };
}

function parseHeritage(v: unknown): ChargenHeritage | null {
  if (!isObj(v) || !isInt(v.id) || v.id <= 0 || typeof v.name !== 'string' || typeof v.enabled !== 'boolean') return null;
  if (!isNonNegInt(v.attribute_credits) || !isNonNegInt(v.skill_credits)) return null;
  const primary = intList(v.primary_start_areas);
  const secondary = intList(v.secondary_start_areas);
  if (!primary || !secondary || !Array.isArray(v.templates) || !Array.isArray(v.genders) || !Array.isArray(v.skill_costs)) return null;
  const templates: { index: number; name: string }[] = [];
  for (const t of v.templates) {
    if (!isObj(t) || !isNonNegInt(t.index) || typeof t.name !== 'string') return null;
    templates.push({ index: t.index, name: t.name });
  }
  const genders = v.genders.map(parseGender).filter((g): g is ChargenGender => g !== null);
  if (genders.length === 0) return null;
  const skill_costs: ChargenSkillCost[] = [];
  for (const c of v.skill_costs) {
    if (!isObj(c) || !isNonNegInt(c.skill) || !isNonNegInt(c.trained) || !isNonNegInt(c.specialize)) return null;
    skill_costs.push({ skill: c.skill, trained: c.trained, specialize: c.specialize });
  }
  return {
    id: v.id, name: v.name, enabled: v.enabled, attribute_credits: v.attribute_credits, skill_credits: v.skill_credits,
    primary_start_areas: primary, secondary_start_areas: secondary, templates, genders, skill_costs,
  };
}

function parseRules(v: unknown, dropped: string[]): ChargenRules | null {
  if (!isObj(v)) return null;
  if (!isNonNegInt(v.attribute_min) || !isNonNegInt(v.attribute_max) || v.attribute_max < v.attribute_min) return null;
  if (!isInt(v.skill_slots) || v.skill_slots <= 0 || v.skill_slots > 256) return null;
  if (!Array.isArray(v.heritages) || !Array.isArray(v.skills) || !Array.isArray(v.start_areas)) return null;
  const skills: ChargenSkill[] = [];
  for (const s of v.skills) {
    if (!isObj(s) || !isNonNegInt(s.id) || s.id >= v.skill_slots || typeof s.name !== 'string'
      || typeof s.trainable !== 'boolean' || typeof s.specializable !== 'boolean') { dropped.push('a malformed skill row'); continue; }
    if (skills.some((k) => k.id === s.id)) { dropped.push(`duplicate skill ${s.id}`); continue; }
    skills.push({ id: s.id, name: s.name, trainable: s.trainable, specializable: s.trainable && s.specializable });
  }
  const start_areas: { index: number; name: string }[] = [];
  for (const a of v.start_areas) {
    if (isObj(a) && isNonNegInt(a.index) && typeof a.name === 'string') start_areas.push({ index: a.index, name: a.name });
  }
  const heritages: ChargenHeritage[] = [];
  for (const h of v.heritages) {
    const p = parseHeritage(h);
    if (!p) { dropped.push('a malformed heritage row'); continue; }
    if (heritages.some((x) => x.id === p.id)) { dropped.push(`duplicate heritage ${p.id}`); continue; }
    // A cost row for a skill the rules do not offer is ignored: such a skill is never trained (sent Inactive).
    p.skill_costs = p.skill_costs.filter((c) => skills.some((s) => s.id === c.skill && s.trainable));
    heritages.push(p);
  }
  return { attribute_min: v.attribute_min, attribute_max: v.attribute_max, skill_slots: v.skill_slots, heritages, skills, start_areas };
}

const EDITABLE_SKILLS: readonly EditableSkills[] = ['none', 'add_trained', 'full'];
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function parsePreset(v: unknown, rules: ChargenRules): ChargenPreset | string {
  if (!isObj(v)) return 'a preset that is not an object';
  const id = v.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'a preset with a bad id';
  if (typeof v.name !== 'string' || v.name === '') return `preset ${id}: no name`;
  const description = typeof v.description === 'string' ? v.description : '';
  const art_key = typeof v.art_key === 'string' ? v.art_key : '';
  const order = isInt(v.order) ? v.order : 0;
  const hs = intList(v.heritages);
  const gs = intList(v.genders);
  if (!hs || !gs) return `preset ${id}: bad heritages or genders`;
  if (!isNonNegInt(v.template_option)) return `preset ${id}: bad template_option`;
  if (!isObj(v.attributes)) return `preset ${id}: no attributes`;
  const attributes = {} as ChargenAttributes;
  for (const k of ATTRIBUTE_KEYS) {
    const n = v.attributes[k];
    if (!isInt(n) || n < rules.attribute_min || n > rules.attribute_max) return `preset ${id}: attribute ${k} out of range`;
    attributes[k] = n;
  }
  if (!isObj(v.skills)) return `preset ${id}: no skills`;
  const specialized = intList(v.skills.specialized);
  const trained = intList(v.skills.trained);
  if (!specialized || !trained) return `preset ${id}: bad skills`;
  const all = [...specialized, ...trained];
  if (new Set(all).size !== all.length) return `preset ${id}: a skill is listed twice`;
  for (const s of all) {
    const row = rules.skills.find((k) => k.id === s);
    if (!row || !row.trainable) return `preset ${id}: skill ${s} is not trainable`;
    if (specialized.includes(s) && !row.specializable) return `preset ${id}: skill ${s} cannot be specialized`;
  }
  if (!isObj(v.editable)) return `preset ${id}: no editable block`;
  // Fail closed: anything but an explicit true / a known mode allows no edit.
  const editable = {
    attributes: v.editable.attributes === true,
    skills: EDITABLE_SKILLS.includes(v.editable.skills as EditableSkills) ? v.editable.skills as EditableSkills : 'none',
    appearance: v.editable.appearance === true,
  };
  let start_area: number | 'choose';
  if (v.start_area === 'choose') start_area = 'choose';
  else if (isNonNegInt(v.start_area)) start_area = v.start_area;
  else return `preset ${id}: bad start_area`;
  // Unknown heritage ids (not in rules) are ignored, as is any heritage the preset's template does not exist for.
  const heritages = hs.filter((h, i) => hs.indexOf(h) === i).filter((h) => {
    const row = rules.heritages.find((r) => r.id === h);
    return !!row && row.templates.some((t) => t.index === v.template_option);
  });
  if (heritages.length === 0) return `preset ${id}: no heritage it allows is in the rules`;
  const genders = gs.filter((g, i) => gs.indexOf(g) === i && g > 0);
  if (genders.length === 0) return `preset ${id}: no gender`;
  return {
    id, name: v.name, description, art_key, order, heritages, genders, template_option: v.template_option,
    attributes, skills: { specialized, trained }, editable, start_area,
  };
}

/** Parse and validate a catalog response body (already JSON-decoded). */
export function parseCatalog(raw: unknown): CatalogParse {
  if (!isObj(raw)) return { ok: false, error: 'the catalog is not a JSON object' };
  if (raw.v !== CATALOG_VERSION) return { ok: false, error: `unsupported catalog version ${JSON.stringify(raw.v)}` };
  const dropped: string[] = [];
  const rules = parseRules(raw.rules, dropped);
  if (!rules) return { ok: false, error: 'the catalog has no usable rules' };
  if (!Array.isArray(raw.presets)) return { ok: false, error: 'the catalog has no presets list' };
  const presets: ChargenPreset[] = [];
  for (const p of raw.presets) {
    const r = parsePreset(p, rules);
    if (typeof r === 'string') { dropped.push(r); continue; }
    if (presets.some((x) => x.id === r.id)) { dropped.push(`duplicate preset ${r.id}`); continue; }
    presets.push(r);
  }
  presets.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, catalog: { v: 1, rules, presets }, dropped };
}

export function heritageOf(catalog: ChargenCatalog, id: number): ChargenHeritage | undefined {
  return catalog.rules.heritages.find((h) => h.id === id);
}
export function genderOf(heritage: ChargenHeritage | undefined, id: number): ChargenGender | undefined {
  return heritage?.genders.find((g) => g.id === id);
}
export const isOlthoi = (heritage: number): boolean => OLTHOI_HERITAGE_IDS.includes(heritage);
/** The server ignores clothing for Gear Knights and both Olthoi. */
export const ignoresClothing = (heritage: number): boolean => heritage === GEAR_KNIGHT_HERITAGE || isOlthoi(heritage);

/** The heritages a preset can actually be made with right now: allowed by the preset, enabled, with a gender the preset allows. */
export function presetHeritages(catalog: ChargenCatalog, preset: ChargenPreset): ChargenHeritage[] {
  return preset.heritages
    .map((id) => heritageOf(catalog, id))
    .filter((h): h is ChargenHeritage => !!h && h.enabled && h.genders.some((g) => preset.genders.includes(g.id)));
}

/** A preset card is offered only when at least one heritage can be made with it. */
export function offeredPresets(catalog: ChargenCatalog): ChargenPreset[] {
  return catalog.presets.filter((p) => presetHeritages(catalog, p).length > 0);
}

/** Owner card art (served by this web app, not by ACE). Keys are restricted to a safe path alphabet. */
export function presetArtUrl(artKey: string): string | null {
  if (!/^[A-Za-z0-9_.\/-]{1,128}$/.test(artKey) || artKey.includes('..') || artKey.startsWith('/')) return null;
  return `/art/chargen/${artKey}.webp`;
}

export interface CatalogFetchResult { ok: true; catalog: ChargenCatalog }
export type CatalogLoad = CatalogFetchResult | { ok: false; error: string; unreachable: boolean };

/** GET the catalog. Never throws: a network failure is `unreachable`, a bad body is not. */
export async function fetchCatalog(url: string, fetchFn: typeof fetch = fetch, timeoutMs = 15_000, signal?: AbortSignal): Promise<CatalogLoad> {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  // The caller's cancel (the player left the loading step) aborts the same request.
  const onCancel = (): void => ctl?.abort();
  if (signal?.aborted) onCancel(); else signal?.addEventListener('abort', onCancel, { once: true });
  try {
    const res = await fetchFn(url, { credentials: 'omit', cache: 'no-cache', signal: ctl?.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, error: `the catalog answered ${res.status}`, unreachable: res.status >= 500 || res.status === 429 };
    let body: unknown;
    try { body = await res.json(); } catch { return { ok: false, error: 'the catalog is not JSON', unreachable: false }; }
    const parsed = parseCatalog(body);
    return parsed.ok ? { ok: true, catalog: parsed.catalog } : { ok: false, error: parsed.error, unreachable: false };
  } catch {
    return { ok: false, error: 'the catalog could not be reached', unreachable: true };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onCancel);
  }
}
