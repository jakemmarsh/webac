/**
 * DreamWeave character-select, step 2: character summaries (browser side, no UI).
 *
 * The contract is in the ACE repo at Docs/WebClient/character-summaries-v1.md (WaffleACE#2419; look.held is an
 * additive optional field, owner ruling 2026-11-30):
 *  - C2S 0x44570001, no body, sent in the AuthConnected state (after the CharacterList);
 *  - S2C 0x44570002: u32 version (1), u32 byteLength, then byteLength bytes of UTF-8 JSON, no padding.
 * ClientConnection already delivers every message it does not know as a generic 'message' event
 * ({ type: 'direct', opcode, payload } with the opcode consumed), and sendMessage takes raw bytes, so no
 * upstream file is touched: this module builds the request bytes and parses the response payload.
 *
 * The payload is untrusted: every failure is a typed result, never a throw. This file is pure (no DOM, no
 * network, no clock unless `now` is passed).
 */

import { GEAR_KNIGHT_HERITAGE } from '../onboarding/catalog.js';

export const OPCODE_SUMMARIES_REQUEST = 0x44570001;
export const OPCODE_SUMMARIES_RESPONSE = 0x44570002;
export const SUMMARIES_VERSION = 1;
/** Hard ceilings on untrusted input: the response rides one game message, so these are far above any real answer. */
const MAX_BYTES = 1 << 20;
const MAX_CHARACTERS = 1000;
const MAX_LIST = 255;
/** look.held (additive to v1): at most this many held items, each appearance list at most HELD_MAX_LIST entries. */
export const HELD_MAX_ITEMS = 4;
export const HELD_MAX_LIST = 64;

// -- wire types ------------------------------------------------------------

export interface OfflineBonus { enabled: boolean; /** FRACTIONAL: 1.0 = +100%. */ multiplier: number; seconds: number }
export interface LookSubPalette { id: number; offset: number; length: number }
export interface LookTextureChange { part: number; old: number; new: number }
export interface LookAnimPart { part: number; model: number }
/**
 * One item in the character's hands (look.held, additive to contract v1): a weapon, shield, caster or held item, with
 * where it hangs (`loc`, ParentLocation), how it is posed (`placement`, Placement) and its own appearance, in the same
 * shapes and units as the look's own fields (sub-palette offset / length in WIRE bytes).
 */
export interface HeldItem {
  loc: number; placement: number; setup: number; scale: number; palette: number;
  sub_palettes: LookSubPalette[]; texture_changes: LookTextureChange[]; anim_parts: LookAnimPart[];
}
export interface CharacterLook {
  setup: number; motion: number; palette: number;
  sub_palettes: LookSubPalette[]; texture_changes: LookTextureChange[]; anim_parts: LookAnimPart[];
  /** The held items; absent when the server sent none. A malformed list arrives as []. */
  held?: HeldItem[];
}
export interface CharacterSummary {
  guid: number; name: string; level: number; heritage: number; gender: number;
  template: string | null; town: string | null; indoors: boolean; last_played_unix: number | null;
  offline_bonus: OfflineBonus; look: CharacterLook | null;
}
export interface CharacterSummaries { enabled: boolean; characters: CharacterSummary[] }

export type SummariesErrorReason = 'too_short' | 'version' | 'length' | 'json' | 'shape';
export interface SummariesError { reason: SummariesErrorReason; detail: string }
export type SummariesParse = { ok: true; summaries: CharacterSummaries } | { ok: false; error: SummariesError };

/** The C2S request: just the opcode (the server ignores any body). */
export function buildSummariesRequest(): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, OPCODE_SUMMARIES_REQUEST, true);
  return b;
}

// -- parsing ---------------------------------------------------------------

const bad = (reason: SummariesErrorReason, detail: string): { ok: false; error: SummariesError } => ({ ok: false, error: { reason, detail } });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isU32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xFFFFFFFF;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const inRange = (v: unknown, lo: number, hi: number): v is number => isInt(v) && v >= lo && v <= hi;
/** Bounds on untrusted numbers: far above any real value, below anything that breaks Date or the display. */
const MAX_COUNT = 1e6; // level, heritage, gender
const MAX_SECONDS = 1e9; // banked bonus seconds
const MAX_MULTIPLIER = 1e4;
const MAX_UNIX = 8.64e12 / 1000; // the Date range, in seconds
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

/** DID classes of the look's ids, as the ObjDesc wire packs them (WritePackedDwordOfKnownType). */
const PALETTE_DID = 0x04000000;
const TEXTURE_DID = 0x05000000;
const GFXOBJ_DID = 0x01000000;

/**
 * An id as the game client reads it off the ObjDesc wire: ACE's WritePackedDwordOfKnownType drops the DID class when
 * the id carries it, and the reader adds it back unconditionally (MessageSerializer.readPackedDwordOfKnownType). The
 * look stores the server's raw ids, and ACE keeps many clothing sub-palette ids WITHOUT the class (0x5C4 for
 * 0x040005C4), so read raw they named no palette and the select doll drew worn clothing untinted. 0 stays 0 (none).
 */
export function knownTypeId(id: number, type: number): number {
  if (id === 0) return 0;
  return (((id & type) !== 0 ? id - type : id) + type) >>> 0;
}

/** The three appearance lists of a look or a held item, each at most `max` entries; undefined when any is malformed. */
function parseAppearanceLists(v: Record<string, unknown>, max: number): Pick<CharacterLook, 'sub_palettes' | 'texture_changes' | 'anim_parts'> | undefined {
  const { sub_palettes: sp, texture_changes: tc, anim_parts: ap } = v;
  if (!Array.isArray(sp) || !Array.isArray(tc) || !Array.isArray(ap)) return undefined;
  if (sp.length > max || tc.length > max || ap.length > max) return undefined;
  const sub_palettes: LookSubPalette[] = [];
  for (const s of sp) {
    if (!isObj(s) || !isU32(s.id) || !isInt(s.offset) || !isInt(s.length)) return undefined;
    sub_palettes.push({ id: knownTypeId(s.id, PALETTE_DID), offset: s.offset, length: s.length });
  }
  const texture_changes: LookTextureChange[] = [];
  for (const t of tc) {
    if (!isObj(t) || !isInt(t.part) || !isU32(t.old) || !isU32(t.new)) return undefined;
    texture_changes.push({ part: t.part, old: knownTypeId(t.old, TEXTURE_DID), new: knownTypeId(t.new, TEXTURE_DID) });
  }
  const anim_parts: LookAnimPart[] = [];
  for (const a of ap) {
    if (!isObj(a) || !isInt(a.part) || !isU32(a.model)) return undefined;
    anim_parts.push({ part: a.part, model: knownTypeId(a.model, GFXOBJ_DID) });
  }
  return { sub_palettes, texture_changes, anim_parts };
}

/**
 * look.held: absent stays absent (undefined); anything malformed (not an array, more than HELD_MAX_ITEMS, any bad entry,
 * a list over HELD_MAX_LIST) is [] - it never voids the look or the summary.
 */
export function parseHeld(v: unknown): HeldItem[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > HELD_MAX_ITEMS) return [];
  const out: HeldItem[] = [];
  for (const e of v) {
    if (!isObj(e)) return [];
    const { loc, placement, setup, scale, palette } = e;
    if (!isU32(loc) || !isU32(placement) || !isU32(setup) || !isU32(palette)) return [];
    if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) return [];
    const lists = parseAppearanceLists(e, HELD_MAX_LIST);
    if (!lists) return [];
    out.push({ loc, placement, setup, scale, palette: knownTypeId(palette, PALETTE_DID), ...lists });
  }
  return out;
}

function parseLook(v: unknown): CharacterLook | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const { setup, motion, palette } = v;
  if (!isU32(setup) || !isU32(motion) || !isU32(palette)) return undefined;
  const lists = parseAppearanceLists(v, MAX_LIST);
  if (!lists) return undefined;
  const look: CharacterLook = { setup, motion, palette: knownTypeId(palette, PALETTE_DID), ...lists };
  const held = parseHeld(v.held);
  if (held !== undefined) look.held = held;
  return look;
}

function parseCharacter(v: unknown): CharacterSummary | string {
  if (!isObj(v)) return 'not an object';
  if (!isU32(v.guid)) return 'guid';
  if (typeof v.name !== 'string' || v.name.length === 0) return 'name';
  if (!inRange(v.level, 0, MAX_COUNT)) return 'level';
  if (!inRange(v.heritage, 0, MAX_COUNT) || !inRange(v.gender, 0, MAX_COUNT)) return 'heritage/gender';
  if (!isStrOrNull(v.template)) return 'template';
  if (!isStrOrNull(v.town)) return 'town';
  if (typeof v.indoors !== 'boolean') return 'indoors';
  if (v.last_played_unix !== null && !inRange(v.last_played_unix, 0, MAX_UNIX)) return 'last_played_unix';
  const ob = v.offline_bonus;
  if (!isObj(ob) || typeof ob.enabled !== 'boolean' || typeof ob.multiplier !== 'number' || !Number.isFinite(ob.multiplier) || ob.multiplier < 0 || ob.multiplier > MAX_MULTIPLIER
    || !inRange(ob.seconds, 0, MAX_SECONDS)) return 'offline_bonus';
  const look = parseLook(v.look);
  if (look === undefined) return 'look';
  return {
    guid: v.guid, name: v.name, level: v.level, heritage: v.heritage, gender: v.gender,
    template: v.template, town: v.town, indoors: v.indoors, last_played_unix: v.last_played_unix,
    offline_bonus: { enabled: ob.enabled, multiplier: ob.multiplier, seconds: ob.seconds }, look,
  };
}

/** Parse the JSON text (the part after the u32 pair). Exposed for the shape tests. */
export function parseSummariesJson(text: string): SummariesParse {
  let root: unknown;
  try { root = JSON.parse(text); } catch { return bad('json', 'not valid JSON'); }
  if (!isObj(root)) return bad('shape', 'root is not an object');
  if (root.v !== SUMMARIES_VERSION) return bad('version', `json v is ${String(root.v)}`);
  if (typeof root.enabled !== 'boolean') return bad('shape', 'enabled');
  if (!Array.isArray(root.characters)) return bad('shape', 'characters');
  if (root.characters.length > MAX_CHARACTERS) return bad('shape', 'too many characters');
  // A malformed row is skipped (a character with no summary is a normal state, so is one the client cannot read);
  // so is a repeated guid (the first wins). Only structural failures above reject the whole answer.
  const characters: CharacterSummary[] = [];
  const seen = new Set<number>();
  for (const raw of root.characters) {
    const c = parseCharacter(raw);
    if (typeof c === 'string' || seen.has(c.guid)) continue;
    seen.add(c.guid);
    characters.push(c);
  }
  return { ok: true, summaries: { enabled: root.enabled, characters: sortSummaries(characters) } };
}

/** Parse a 0x44570002 payload (the opcode already consumed by ClientConnection). Never throws. */
export function parseSummariesResponse(payload: Uint8Array | undefined): SummariesParse {
  try {
    if (!payload || payload.length < 8) return bad('too_short', 'fewer than 8 bytes');
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const version = dv.getUint32(0, true);
    if (version !== SUMMARIES_VERSION) return bad('version', `wire version ${version}`);
    const byteLength = dv.getUint32(4, true);
    if (byteLength > MAX_BYTES) return bad('length', 'declared length too large');
    if (payload.length - 8 !== byteLength) return bad('length', `declared ${byteLength}, got ${payload.length - 8}`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(8)); } catch { return bad('json', 'not valid UTF-8'); }
    return parseSummariesJson(text);
  } catch {
    return bad('shape', 'unreadable payload');
  }
}

// -- ordering --------------------------------------------------------------

const cmpText = (a: string, b: string): number => {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Level descending; ties by last played, most recent first (never played last); then name. Returns a new array. */
export function sortSummaries(list: readonly CharacterSummary[]): CharacterSummary[] {
  return [...list].sort((a, b) => {
    if (a.level !== b.level) return b.level - a.level;
    const pa = a.last_played_unix ?? -1, pb = b.last_played_unix ?? -1;
    if (pa !== pb) return pb - pa;
    return cmpText(a.name, b.name);
  });
}

// -- formatting ------------------------------------------------------------

/** Heritage names by HeritageGroup id: ACE's HeritageGroupExtensions.ToSentence, except id 6, shown as "Gear Knight" (ToSentence says "Gearknight"; the chargen catalog says "Gear"). */
export const HERITAGE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Aluvian', 2: "Gharu'ndim", 3: 'Sho', 4: 'Viamontian', 5: 'Umbraen', 6: 'Gear Knight', 7: 'Tumerok',
  8: 'Lugian', 9: 'Empyrean', 10: 'Penumbraen', 11: 'Undead', 12: 'Olthoi', 13: 'Olthoi',
});

/**
 * The name to SHOW for a catalog heritage. The chargen catalog carries the dat's text, which is "Gear" for id 6; the door
 * shows "Gear Knight" everywhere. Heritages are identified by id, never by name, and nothing here changes what is sent.
 */
export function heritageDisplayName(id: number, catalogName: string): string {
  return id === GEAR_KNIGHT_HERITAGE ? HERITAGE_NAMES[GEAR_KNIGHT_HERITAGE]! : catalogName;
}

/** C# Math.Round default (half to even), which ACE uses for the same percentage. */
function roundHalfEven(x: number): number {
  if (!Number.isFinite(x)) return x;
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** ACE Player_OfflineBonus.FormatOfflineBonusDuration: "Xh Ym" from an hour up, "Ym Zs" from a minute, else "Zs". */
export function formatBonusDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h >= 1) return `${h}h ${m}m`;
  if (m >= 1) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/** "+100% XP and Luminance for 1h 16m", "None banked", or null when the server's bonus is off (show nothing). */
export function formatOfflineBonus(b: OfflineBonus): string | null {
  if (!b.enabled) return null;
  if (b.seconds <= 0) return 'None banked';
  return `+${roundHalfEven(b.multiplier * 100)}% XP and Luminance for ${formatBonusDuration(b.seconds)}`;
}

/**
 * "Level 126 · Aluvian Swordsman · Holtburg". The heritage name comes from `heritageNames` (the chargen catalog, when the
 * caller has it) and falls back to HERITAGE_NAMES; an unknown heritage and a null template are simply left out.
 * No town: "Indoors" when indoors, else "Somewhere in Dereth".
 */
export function formatDetailLine(c: CharacterSummary, heritageNames?: (id: number) => string | undefined): string {
  const heritage = heritageNames?.(c.heritage) ?? HERITAGE_NAMES[c.heritage];
  const who = [heritage, c.template].filter((p): p is string => !!p && p.length > 0).join(' ');
  const where = c.town ?? (c.indoors ? 'Indoors' : 'Somewhere in Dereth');
  return [`Level ${c.level}`, who, where].filter((p) => p.length > 0).join(' · ');
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Calendar days (local time) from `then` to `now`, DST-safe. */
function calendarDaysBetween(then: Date, now: Date): number {
  const a = Date.UTC(then.getFullYear(), then.getMonth(), then.getDate());
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((b - a) / 86_400_000);
}

/** "today", "yesterday", "N days ago" (2-6), "last week" (7-13), else "YYYY-MM-DD"; null (never logged out since the server began tracking it) is "New"; an unusable date is "unknown". */
export function formatLastPlayed(unix: number | null, now: Date = new Date()): string {
  if (unix === null) return 'New';
  const then = new Date(unix * 1000);
  if (!Number.isFinite(unix) || Number.isNaN(then.getTime()) || Number.isNaN(now.getTime())) return 'unknown';
  const days = calendarDaysBetween(then, now);
  if (days <= 0) return 'today'; // also a clock-skewed future stamp
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'last week';
  return `${then.getFullYear()}-${pad2(then.getMonth() + 1)}-${pad2(then.getDate())}`;
}
