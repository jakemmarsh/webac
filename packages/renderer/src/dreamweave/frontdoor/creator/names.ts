/**
 * The creator's suggested character name: a made-up, heritage-flavoured name from syllable lists, so the name field
 * is never empty and the player can Create without typing.
 *
 * Rules a generated name must meet. ACE itself checks no length or alphabet (CharacterHandler.CharacterCreateEx only
 * asks the taboo table, the world's creature names and whether a live character already has the name), so the
 * shape rules are the creator's own `nameAcceptable` (creatorState.ts): 2 to 32 letters, single spaces, apostrophes
 * or hyphens only between letters, starting with a letter. Every name made here passes it (checked before it is
 * returned, with a fixed fallback if a list edit ever broke that), and stays well under 32.
 *
 * Randomness is `crypto.getRandomValues` (the front door never uses the engine's weak default source for anything
 * the player keeps). A caller may pass its own unit source, which is how the tests script the draws.
 */
import { nameAcceptable } from '../../onboarding/creatorState.js';

/** A draw in [0, 1). */
export type UnitRandom = () => number;

let fallbackState = (Date.now() ^ 0x9e3779b9) >>> 0;
/** A unit draw from crypto.getRandomValues (a seeded xorshift only where the page has no crypto, which no supported browser lacks). */
export function cryptoUnit(): number {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.getRandomValues) {
    const buf = new Uint32Array(1);
    c.getRandomValues(buf);
    return buf[0] / 0x1_0000_0000;
  }
  fallbackState ^= fallbackState << 13; fallbackState >>>= 0;
  fallbackState ^= fallbackState >>> 17;
  fallbackState ^= fallbackState << 5; fallbackState >>>= 0;
  return fallbackState / 0x1_0000_0000;
}

interface Flavour {
  starts: readonly string[];
  mids: readonly string[];
  ends: readonly string[];
  surnames: readonly string[];
  /** Chance (0..1) of an apostrophe between the first and last piece. */
  apostrophe?: number;
}

const GENERIC: Flavour = {
  starts: ['Ae', 'Bel', 'Cor', 'Dra', 'El', 'Fa', 'Gor', 'Iv', 'Kal', 'Lyr', 'Mal', 'Nor', 'Or', 'Syl', 'Thal', 'Vel', 'Zan'],
  mids: ['a', 'e', 'i', 'o', 'an', 'en', 'ar', 'el'],
  ends: ['dan', 'lith', 'mir', 'ren', 'sa', 'thos', 'vane', 'wyn', 'dris', 'nara', 'ion', 'ell'],
  surnames: ['Vane', 'Ashdown', 'Thorne', 'Marrow', 'Wren', 'Hollis', 'Blackwood', 'Fenn', 'Lorne', 'Ashby', 'Rook', 'Dusk'],
};

/** Keyed by ACE's HeritageGroup (Entity/Enum/HeritageGroup.cs), which is also the catalog's heritage id. */
const FLAVOURS: Readonly<Record<number, Flavour>> = {
  1: { // Aluvian
    starts: ['Bran', 'Cael', 'Dun', 'Eir', 'Fer', 'Gar', 'Kil', 'Mor', 'Rhy', 'Tor', 'Ael', 'Bri', 'Dar', 'Fin', 'Lor'],
    mids: ['a', 'e', 'o', 'an', 'en', 'or', 'el'],
    ends: ['gan', 'wyn', 'dric', 'thar', 'mund', 'lin', 'ric', 'nor', 'dan', 'wen', 'ys'],
    surnames: ['Macrae', 'Ardmore', 'Glenross', 'Kinloch', 'Dunmore', 'Rosswick', 'Carrow', 'Thornley', 'Hartwell', 'Callan'],
  },
  2: { // Gharu'ndim
    starts: ['Ash', 'Zah', 'Kha', 'Nas', 'Rah', 'Sal', 'Tam', 'Yas', 'Far', 'Haz', 'Jab', 'Qas'],
    mids: ['i', 'a', 'ir', 'ar'],
    ends: ['im', 'id', 'an', 'ar', 'ir', 'ah', 'ib', 'un', 'ira'],
    surnames: ['Alhazir', 'Bensaid', 'Darwish', 'Farouk', 'Kasimir', 'Nasrid', 'Tamsir', 'Zahrani'],
    apostrophe: 0.3,
  },
  3: { // Sho
    starts: ['Ka', 'Shi', 'To', 'Ha', 'Mi', 'Ren', 'Yu', 'Ta', 'Ao', 'Su', 'Ni', 'Ri'],
    mids: ['ra', 'ko', 'mi', 'shi', 'na', 'ke', 'to'],
    ends: ['ro', 'ru', 'ki', 'mi', 'to', 'ko', 'shin', 'jin', 'ka', 'ne'],
    surnames: ['Takeda', 'Mizuno', 'Hayashi', 'Okada', 'Sakurai', 'Nakamura', 'Kurosawa', 'Hoshino'],
  },
  4: { // Viamontian
    starts: ['Ale', 'Ber', 'Cla', 'Dor', 'Edu', 'Gil', 'Hu', 'Lu', 'Mar', 'Pie', 'Ray', 'Vi'],
    mids: ['a', 'e', 'o', 'ri', 'ni'],
    ends: ['xandre', 'nard', 'mont', 'bert', 'ric', 'laire', 'chon', 'nault', 'vin', 'tienne'],
    surnames: ['Beaumont', 'Delacroix', 'Montfort', 'Valmont', 'Ravenel', 'Duclos', 'Marchand', 'Lenoir'],
  },
};

const pick = <T>(list: readonly T[], rnd: UnitRandom): T => list[Math.min(list.length - 1, Math.floor(rnd() * list.length))];

/** Three of a letter in a row, or a doubled apostrophe, reads as a typo: drop the extra. */
const tidy = (s: string): string => s.replace(/(.)\1{2,}/gi, '$1$1').replace(/'{2,}/g, "'");
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Fixed fallback: valid by construction, used only if a draw produced something `nameAcceptable` refuses. */
const FALLBACK = 'Aelith Vane';

/**
 * A suggested name for `heritage` (the catalog's heritage id; an unknown or unflavoured heritage gets the neutral
 * list). One word, or a first name and a surname about half the time. Always passes `nameAcceptable`.
 */
export function generateName(heritage: number, rnd: UnitRandom = cryptoUnit): string {
  const f = FLAVOURS[heritage] ?? GENERIC;
  for (let attempt = 0; attempt < 12; attempt++) {
    const start = pick(f.starts, rnd);
    const mid = rnd() < 0.5 ? pick(f.mids, rnd) : '';
    const end = pick(f.ends, rnd);
    const join = f.apostrophe && rnd() < f.apostrophe ? "'" : '';
    const first = capital(tidy(`${start}${mid}${join}${end}`));
    const name = rnd() < 0.5 ? `${first} ${pick(f.surnames, rnd)}` : first;
    if (nameAcceptable(name)) return name;
  }
  return FALLBACK;
}
