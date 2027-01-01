/**
 * BUG.gear-compare-counts-buffs (2026-12-25) — an item's own figures: what an appraisal says of its armor level,
 * protections and weapon numbers, without the spells cast on it. One notion for every place the agent tools hold one
 * piece of gear against another (gear.ts, sellGear.ts, ac_appraise): a mage in Impenetrability VI (+200) and banes was
 * told a Breastplate of 239 was "61 LESS" than the worn one of 100, shown as 300, and sold his upgrades for hours.
 *
 * What the servers put in the numbers:
 *  - ACE and ClassicACE (AppraiseInfo.cs AddPropertyEnchantments, ArmorProfile.cs, WeaponProfile.cs): the property plus
 *    the enchantments on the item, and for a weapon you wield your auras (unless it is unenchantable, ResistMagic 36 at
 *    9999 or more: WorldObject.IsEnchantable). The enchantments on the item are listed in its spell book (activeSpellIds),
 *    the auras only with show_aura_buff (off by default). Of the spells of one category only the strongest counts.
 *  - GDL, GDLE and the AC1999 server (ObjectMsgs.cpp EnchantInt / EnchantFloat, setArmorProfileMod): the same sums, but
 *    never which enchantments they are. All of them say WHICH figures are enchanted, in the highlight masks (retail
 *    draws those green or red), so there a figure whose bit is clear is the item's own, one seen clear earlier in the
 *    session still is ({@link rememberOwn}), and any other can't be told: said as such, never guessed.
 *
 * An item's own cantrips are part of it: whatever is cast comes on top of them. They count, worn or not. Its own spells
 * of the ordinary levels (an Impenetrability V in its spell book) don't: they work only while it is worn and has mana,
 * and give way to a stronger cast of the same kind.
 *
 * Not for loot rules: the VTank, UtilityBelt and Mag-Tools fields keep the numbers those plugins read (docs/vtank-formats.md).
 */
import { ITEM_SPELL_MODS } from './itemSpellMods.ts';
import type { AgentAppraisal } from './itemRecord.ts';

/** What an appraisal told (AgentAppraisal; a page's older record may lack the later fields). */
export type FigureSource = Pick<AgentAppraisal, 'int' | 'float'> & Partial<Pick<AgentAppraisal, 'spellIds' | 'activeSpellIds' | 'enchanted' | 'auras' | 'own'>>;
/** An enchantment on you, with its stat mod as the server sent it. */
export interface AuraMod { spellId?: number; statModType?: number; statModKey?: number; statModValue?: number }

interface Mod { key: number; value: number; mul: boolean; category: number; own: boolean }
const MODS = new Map<number, Mod>(ITEM_SPELL_MODS.map(([id, key, value, mul, category, own]) => [id, { key, value, mul: !!mul, category, own: !!own }]));

/** EnchantmentTypeFlags (ACE): Int, Float, Multiplicative. */
const E_INT = 0x4, E_FLOAT = 0x8, E_MULTIPLICATIVE = 0x4000;
/** The item property an aura on you raises: by the property itself, or its WeaponAura* twin (ACE EnchantmentManager GetDamageBonus, GetWeaponSpeedMod, GetAttackMod, GetDefenseMod, GetManaConvMod, GetElementalDamageMod). */
const AURA_INT: Readonly<Record<number, number>> = { 44: 44, 360: 44, 49: 49, 361: 49 };
const AURA_FLOAT: Readonly<Record<number, number>> = { 62: 62, 168: 62, 29: 29, 169: 29, 152: 152, 170: 152, 144: 144, 171: 144 };

export const ARMOR_LEVEL = 28, DAMAGE = 44, WEAPON_TIME = 49;
const INT_KEYS = new Set([ARMOR_LEVEL, DAMAGE, WEAPON_TIME]);
/** The protections (PropertyFloat ArmorModVs*), in the examine window's order. */
export const PROTECTIONS: ReadonlyArray<readonly [number, string]> = [[13, 'slashing'], [14, 'piercing'], [15, 'bludgeoning'], [17, 'fire'], [16, 'cold'], [18, 'acid'], [19, 'electric']];
/** ArmorProfile.cs clamps a protection here: at the limit the spells' part of it can't be taken off again. */
const PROTECTION_LIMIT = 2;

/** Each figure's bit in the appraisal's highlight masks (ACE ArmorMask, WeaponMask, ResistMask; the same bits from GDL and AC1999). */
const BITS: Readonly<Record<number, readonly ['armor' | 'weapon' | 'resist', number]>> = {
  28: ['armor', 0x1], 13: ['armor', 0x2], 14: ['armor', 0x4], 15: ['armor', 0x8], 16: ['armor', 0x10], 17: ['armor', 0x20], 18: ['armor', 0x40], 19: ['armor', 0x80],
  62: ['weapon', 0x1], 29: ['weapon', 0x2], 49: ['weapon', 0x4], 44: ['weapon', 0x8], 22: ['weapon', 0x10], 63: ['weapon', 0x20], 144: ['resist', 0x1000], 152: ['resist', 0x2000],
};
/** ResistMagic (PropertyInt 36) from which a wielder's auras don't reach a weapon (WorldObject.IsEnchantable). */
const RESIST_MAGIC = 36, UNENCHANTABLE = 9999;

const shownOf = (d: FigureSource, key: number): number | undefined => (INT_KEYS.has(key) ? d.int[key] : d.float[key]);
/** Whether the server marked this figure as enchanted; undefined: it sent no mask for it. */
const marked = (d: FigureSource, key: number): boolean | undefined => {
  const b = BITS[key], mask = b && d.enchanted?.[b[0]];
  return mask === undefined ? undefined : (mask & b![1]) !== 0;
};

/** Your auras that are in this appraisal's weapon figures. */
export function weaponAuras(enchantments: readonly AuraMod[]): AuraMod[] {
  return enchantments.filter((e) => e.statModValue && (((e.statModType ?? 0) & E_INT && AURA_INT[e.statModKey ?? -1] !== undefined) || ((e.statModType ?? 0) & E_FLOAT && AURA_FLOAT[e.statModKey ?? -1] !== undefined)))
    .map(({ spellId, statModType, statModKey, statModValue }) => ({ ...(spellId !== undefined ? { spellId } : {}), statModType, statModKey, statModValue }) as AuraMod);
}

/** The spells in a figure: those cast on it (or on you), of each category the strongest; and the item's own cantrips not at work now. */
function spellsIn(d: FigureSource, key: number, auras: readonly AuraMod[]): { off: Array<{ value: number; mul: boolean }>; add: Array<{ value: number; mul: boolean }>; listed: boolean } {
  const own = new Set(d.spellIds ?? []), active = new Set(d.activeSpellIds ?? []);
  const top = new Map<string, { value: number; mul: boolean }>();
  const put = (cat: string, value: number, mul: boolean): void => {
    const t = top.get(cat), size = (v: number): number => (mul ? Math.abs(Math.log(v)) : Math.abs(v));
    if (!t || size(value) > size(t.value)) top.set(cat, { value, mul });
  };
  let listed = false;
  for (const id of active) {
    const m = MODS.get(id);
    if (m?.key !== key) continue;
    listed = true;
    if (!(m.own && own.has(id))) put(`i${m.category}`, m.value, m.mul);
  }
  if ((d.int[RESIST_MAGIC] ?? 0) < UNENCHANTABLE) {
    for (const e of auras) {
      const type = e.statModType ?? 0;
      if (!e.statModValue || (e.spellId !== undefined && active.has(e.spellId))) continue;
      if ((type & E_INT ? AURA_INT[e.statModKey ?? -1] : type & E_FLOAT ? AURA_FLOAT[e.statModKey ?? -1] : undefined) !== key) continue;
      listed = true;
      put(`y${(e.spellId !== undefined ? MODS.get(e.spellId)?.category : undefined) ?? `k${e.statModKey}`}`, e.statModValue, (type & E_MULTIPLICATIVE) !== 0);
    }
  }
  // Two cantrips of one category (a Minor and a Major) don't add up either.
  const add = new Map<number, { value: number; mul: boolean }>();
  for (const id of own) {
    const m = MODS.get(id);
    if (m?.key !== key || !m.own || active.has(id)) continue;
    const t = add.get(m.category);
    if (!t || Math.abs(m.value) > Math.abs(t.value)) add.set(m.category, { value: m.value, mul: m.mul });
  }
  return { off: [...top.values()], add: [...add.values()], listed };
}

/**
 * The spells at work on an item: those its appraisal lists, or, from a server that lists none (the GDL family's appraisal
 * has only the item's own spell book: ObjectMsgs.cpp IdentifyObject), its own spells whose figure the server marked as
 * enchanted. BUG.gdl-item-spells-not-on: there every worn piece's own Impenetrability and Banes read as off, in Mag-Tools'
 * mana list ("Not Active", no time left) and after an equip. On ACE a marked armor figure always comes with its spell
 * listed (AppraiseInfo.AddEnchantments); a weapon figure your own aura is in says nothing of the weapon's spells.
 */
export function spellsOnItem(d: FigureSource): number[] {
  const listed = d.activeSpellIds ?? [];
  if (listed.length) return [...listed];
  const byAura = new Set((d.auras ?? []).map((e) => ((e.statModType ?? 0) & E_INT ? AURA_INT[e.statModKey ?? -1] : AURA_FLOAT[e.statModKey ?? -1])));
  return (d.spellIds ?? []).filter((id) => { const m = MODS.get(id); return !!m && marked(d, m.key) === true && !byAura.has(m.key); });
}

/** Whether the figure an item spell changes is marked as enchanted; undefined: no such spell, figure or mask, so it can't be told. */
export function itemSpellMarked(d: FigureSource, id: number): boolean | undefined {
  const m = MODS.get(id);
  return m && shownOf(d, m.key) !== undefined ? marked(d, m.key) : undefined;
}

/** The appraisal with {@link spellsOnItem} as its active list (Mag-Tools' mana tracker). */
export function withSpellsOnItem<T extends FigureSource>(d: T | undefined): T | undefined {
  return d && !d.activeSpellIds?.length ? { ...d, activeSpellIds: spellsOnItem(d) } : d;
}

/** An inventory row's armor figures (AgentItem.ownArmor, spellArmor, protections) from its appraisal; the protections of an armor piece only. */
export function ownArmorRow(d: FigureSource, piece: boolean): { ownArmor?: number | null; spellArmor?: number; protections?: Array<number | null> } {
  const al = ownFigure(d, ARMOR_LEVEL);
  if (!al) return {};
  const spell = ownArmorSpells(d);
  const prot = piece ? PROTECTIONS.map(([k]) => ownFigure(d, k)?.own ?? null) : [];
  return { ...(al.own !== al.shown ? { ownArmor: al.own } : {}), ...(spell ? { spellArmor: spell } : {}), ...(prot.some((p) => p !== null) ? { protections: prot } : {}) };
}

export interface OwnFigure {
  /** The item's own, spells off and its cantrips in; null: it can't be told. */
  own: number | null;
  /** What the appraisal (and the examine window) says. */
  shown: number;
}

const round = (key: number, v: number): number => (INT_KEYS.has(key) ? Math.round(v) : Math.round(v * 1e4) / 1e4);

/**
 * One figure of an item, by its property id (28 armor level, 13-19 protections; 44 damage, 49 speed, 62 attack, 29 melee
 * defense, 63 damage modifier, 144 mana conversion, 152 elemental damage), or null when the appraisal has none. `auras`:
 * your enchantments, for an older record of a weapon in hand that lacks its own (AgentAppraisal.auras).
 */
export function ownFigure(d: FigureSource, key: number, auras: readonly AuraMod[] = []): OwnFigure | null {
  const shown = shownOf(d, key);
  if (shown === undefined) return null;
  const { off, add, listed } = spellsIn(d, key, d.auras ?? auras);
  const withCantrips = (v: number): number => round(key, add.reduce((t, m) => (m.mul ? t * m.value : t + m.value), v));
  const seen = d.own?.[key];
  // Enchanted by something it does not name, or held at a limit: only an earlier look at it without spells says.
  const limit = off.length > 0 && ((key >= 13 && key <= 19 && Math.abs(shown) >= PROTECTION_LIMIT) || (key === WEAPON_TIME && shown <= 0));
  if ((marked(d, key) && !listed) || limit) return { own: seen !== undefined ? withCantrips(seen) : null, shown };
  let own = off.reduce((t, m) => (m.mul ? t / m.value : t - m.value), shown);
  // CustomDM shows worn armor capped to your armor skill (ClassicACE AppraiseInfo, IsArmorCapped): the piece did not get worse.
  if (key === ARMOR_LEVEL && seen !== undefined && seen > own && listed) own = seen;
  return { own: withCantrips(own), shown };
}

/** The figures of `next` the server says carry no spell, over those an earlier appraisal of the item did ({@link FigureSource}.own). */
export function rememberOwn(prev: FigureSource | undefined, next: FigureSource): Record<number, number> | undefined {
  const out: Record<number, number> = { ...prev?.own };
  for (const k of Object.keys(BITS).map(Number)) {
    const v = shownOf(next, k);
    if (v !== undefined && marked(next, k) === false && !spellsIn(next, k, next.auras ?? []).listed) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

const NAMES: ReadonlyArray<readonly [number, string]> = [
  [ARMOR_LEVEL, 'armor level'], ...PROTECTIONS.map(([k, n]) => [k, `${n} protection`] as const), [DAMAGE, 'damage'], [WEAPON_TIME, 'speed'],
  [62, 'attack bonus'], [29, 'melee defense bonus'], [63, 'damage modifier'], [152, 'elemental damage bonus'], [144, 'mana conversion bonus'],
];
const say = (key: number, v: number): string => {
  if (INT_KEYS.has(key)) return String(v);
  if (key >= 13 && key <= 19) return v.toFixed(2);
  const p = (key === 144 ? v : v - 1) * 100;
  return `${p >= 0 ? '+' : ''}${p.toFixed(1)}%`;
};

/** "without the spells on it now: armor level 100 (300 with them), …", after an appraisal's text; '' when no spell changes a figure. */
export function ownFiguresText(d: FigureSource, auras: readonly AuraMod[] = []): string {
  const parts: string[] = [], untold: string[] = [];
  for (const [key, name] of NAMES) {
    const f = ownFigure(d, key, auras);
    if (!f) continue;
    if (f.own === null) untold.push(name);
    else if (say(key, f.own) !== say(key, f.shown)) parts.push(`${name} ${say(key, f.own)} (${say(key, f.shown)} now)`);
  }
  return [
    ...(parts.length ? [`its own figures, without spells cast on it${d.spellIds?.some((s) => MODS.get(s)?.own) ? ' and with its own cantrips' : ''}: ${parts.join(', ')}`] : []),
    ...(untold.length ? [`the figures above include spells cast on it, and this server does not say how much: its own ${untold.join(', ')} can't be told until they wear off`] : []),
  ].join('\n');
}

/** The armor level an item's own spell of the ordinary levels adds while it is worn and has mana (not in {@link ownFigure}: a stronger cast replaces it); 0: none. */
export function ownArmorSpells(d: FigureSource & { spells?: string[] }): number {
  return Math.max(0, ...(d.spellIds ?? []).map((s) => { const m = MODS.get(s); return m && m.key === ARMOR_LEVEL && !m.own ? m.value : 0; }));
}
