/**
 * BUG.sell-all-sells-hand-equipped (2026-12-25) — which weapons, casters, armor and jewelry in your packs a sale that picks items
 * by itself keeps back: what beats, or is not clearly worse than, what holds its slot now, when you could use it. A
 * routine wielded its profile's old staff again over a better orb its agent had equipped, and ac_sell all=true sold the
 * orb as loot. What was worn this session is kept by AgentItem.yours whatever its figures; this is the rest: gear never
 * worn, and everything after a relog.
 *
 * The rule, from the figures an appraisal carries:
 * - *Could use*: every wield requirement your sheet can judge is met, and a weapon's skill (PropertyInt WeaponSkill 48; a
 *   caster: any magic school) is trained. Gear you can't use is loot.
 * - *Clearly worse*: no figure higher and at least one lower. Weapons: average damage, damage modifier with elemental
 *   bonus, a caster's elemental damage and mana conversion, attack and defense bonus, the imbues' rating
 *   (weaponLadder.weaponRating), a rend, slayer or major-or-better cantrip the other lacks. Armor: gear.ts wearCompare's verdict.
 * - Weapons are compared within a kind and skill, against the one in hand and those kept anyway; then the pack's own
 *   among themselves, so a hunt's junk comes down to the best of a kind, also where nothing is in hand.
 * - Jewelry and what else has neither armor nor damage (a cloak, a trinket) has no figure to compare: a major-or-better
 *   cantrip keeps it, unless a piece for the same slot that stays anyway has all of those too (BUG.sell-all-sells-cantrip-ring:
 *   a Ring with a major cantrip, its Arcane Lore still too high to wear, went with the loot, JawnTide 2026-12-28). One
 *   you can't wear yet counts too: jewelry asks for a level or lore you grow into, where a weapon's or armor's
 *   requirement is mostly another build's.
 * - No appraisal, or a failed one: kept, and said ("when unsure, keep").
 *
 * An appraisal's numbers include the enchantments on the item, and for a wielded weapon your auras, so a buffed old weapon
 * would beat an unbuffed better one: every figure here is the item's own (ownFigures.ts). One that can't be told (a server
 * that marks a figure enchanted and doesn't say by what) is never "clearly worse", and never makes the other so.
 *
 * Not weighed: its element, speed and lesser spells. Pure: the caller appraises (AgentApi.bulkInventory).
 */
import { PropertyFloat, PropertyInt } from '@ac/shared';
import { bulkKeepReason } from './format.ts';
import { isArmorPiece, ownAl, wearCompare } from './gear.ts';
import type { AgentAppraisal } from './itemRecord.ts';
import { ownArmorRow, ownFigure, type AuraMod, type FigureSource } from './ownFigures.ts';
import { weaponRating } from './macro/weaponLadder.ts';
import { carriedWeaponKind } from './macro/wieldedWeapon.ts';
import type { AgentItem } from './types.ts';

/** What an appraisal told (AgentAppraisal; a page's older record may lack the spell ids). */
type GearAppraisal = FigureSource & Pick<AgentAppraisal, 'spells' | 'failed'>;

export interface SellGearInput {
  items: readonly AgentItem[];
  appraisal: (guid: number) => GearAppraisal | null;
  skills: ReadonlyArray<{ id: number; name: string; training: string }>;
  /** Your active enchantments, with their stat mods as the server sent them. */
  enchantments: readonly AuraMod[];
}

/** Creature, Item, Life, War and Void Magic (ACE Skill 31-34, 43). */
const MAGIC_SCHOOLS = new Set([31, 32, 33, 34, 43]);
const REND_BITS = 0x3f8;

/** Appraised with its numbers. */
const read = (d: GearAppraisal | null): d is GearAppraisal => !!d && !d.failed;

/** Major 1, Epic 2, Legendary 3: its best cantrip's tier. */
function cantripTier(d: GearAppraisal): number {
  return (d.spells ?? []).reduce((t, s) => Math.max(t, /^Legendary /.test(s) ? 3 : /^Epic /.test(s) ? 2 : /^Major /.test(s) ? 1 : 0), 0);
}

/** Those cantrips, by name. */
const cantrips = (d: GearAppraisal): string[] => (d.spells ?? []).filter((s) => /^(?:Major|Epic|Legendary) /.test(s));

/** `value` NaN: its own can't be told. */
interface Figure { name: string; value: number; text: string }
const pct = (v: number): string => `${v >= 1 ? '+' : ''}${((v - 1) * 100).toFixed(1)}%`;

function weaponFigures(it: AgentItem, d: GearAppraisal, kind: string, inp: SellGearInput): Figure[] {
  // An older record of the weapon in hand lacks the auras of its time: those on you now stand in.
  const auras = it.where === 'equipped' ? inp.enchantments : [];
  const fig = (id: number): number => { const f = ownFigure(d, id, auras); return f ? f.own ?? NaN : 0; };
  const out: Figure[] = [];
  const add = (name: string, value: number, text: string): void => { out.push({ name, value, text }); };
  if (kind === 'caster') {
    const el = fig(PropertyFloat.ElementalDamageMod);
    add('elemental damage', el, pct(el));
    const mc = fig(PropertyFloat.ManaConversionMod);
    add('mana conversion', mc, `${(mc * 100).toFixed(1)}%`);
  } else {
    const dmg = fig(PropertyInt.Damage) * (1 - (d.float[PropertyFloat.DamageVariance] ?? 0) / 2);
    add('average damage', dmg, dmg.toFixed(1));
    if (kind === 'missile') {
      const mod = fig(PropertyFloat.DamageMod), el = d.int[PropertyInt.ElementalDamageBonus] ?? 0;
      add('damage modifier', mod, pct(mod));
      add('elemental bonus', el, `+${el}`);
    } else {
      const off = fig(PropertyFloat.WeaponOffense);
      add('attack', off, pct(off));
    }
  }
  const def = fig(PropertyFloat.WeaponDefense);
  add('melee defense', def, pct(def));
  const rating = weaponRating({ ints: d.int, floats: d.float });
  add('imbues', rating, rating ? 'imbued' : 'none');
  const tier = cantripTier(d);
  add('best cantrip', tier, ['none', 'major', 'epic', 'legendary'][tier]!);
  return out;
}

/** What a weapon has that figures don't rank: its rends and the kind it slays. */
const marks = (d: GearAppraisal): string[] => {
  const rend = (d.int[PropertyInt.ImbuedEffect] ?? 0) & REND_BITS;
  const slay = d.int[PropertyInt.SlayerCreatureType];
  return [...(rend ? [`rend ${rend}`] : []), ...(slay ? [`slayer ${slay}`] : [])];
};

const EPS = 5e-4;
interface Weighed { it: AgentItem; figures: Figure[]; marks: string[] }
/** a against b: the first thing a has over b (null: nothing), and whether anything of a is lower. */
function over(a: Weighed, b: Weighed): { up: string | null; down: boolean } {
  const mark = a.marks.find((m) => !b.marks.includes(m));
  const hi = a.figures.map((f, i) => [f, b.figures[i]!] as const).find(([f, g]) => f.value > g.value + EPS);
  const dark = a.figures.find((f, i) => Number.isNaN(f.value) || Number.isNaN(b.figures[i]!.value));
  return {
    up: hi ? `${hi[0].name} ${hi[0].text} against ${hi[1].text}` : mark ? `it has a ${mark.split(' ')[0]} the other lacks` : dark ? `the ${dark.name} without spells can't be told` : null,
    down: a.figures.some((f, i) => f.value < b.figures[i]!.value - EPS) || b.marks.some((m) => !a.marks.includes(m)),
  };
}

const weaponKindOf = (it: AgentItem): string | null => (it.validLocations === undefined && it.where !== 'equipped' ? null : carriedWeaponKind(it));

/** ItemType Clothing | Jewelry with neither armor nor a weapon's slot: judged by its cantrips alone. */
const isTrinket = (it: AgentItem): boolean => ((it.itemType ?? 0) & 0xc) !== 0 && (it.validLocations ?? 0) !== 0 && !isArmorPiece(it) && weaponKindOf(it) === null;

/** The pack items this rule judges: weapons, casters, armor and jewelry whose slots are known, not kept by another rule already. */
function candidates(items: readonly AgentItem[]): AgentItem[] {
  return items.filter((it) => it.where !== 'equipped' && it.validLocations !== undefined && (it.value ?? 0) > 0 && !bulkKeepReason({ ...it, gearKeep: undefined }) && (weaponKindOf(it) !== null || isArmorPiece(it) || isTrinket(it)));
}

const sameSlot = (a: AgentItem, b: AgentItem): boolean => ((a.validLocations ?? 0) & (b.validLocations ?? b.mask ?? 0)) !== 0;
const canUse = (it: AgentItem): boolean => !(it.wieldReqs ?? []).some((r) => r.met === false);
function skillOf(it: AgentItem, d: GearAppraisal, kind: string, inp: SellGearInput): { key: string; name: string; trained: boolean } {
  if (kind === 'caster') return { key: 'caster', name: 'caster', trained: !inp.skills.length || inp.skills.some((s) => MAGIC_SCHOOLS.has(s.id) && s.training !== 'untrained') };
  const id = d.int[PropertyInt.WeaponSkill];
  const s = inp.skills.find((x) => x.id === id);
  const thrown = kind === 'missile' && it.ammoType === undefined;
  return { key: `${kind}${thrown ? ' thrown' : ''} ${id ?? ''}`, name: s ? `${s.name} weapon` : 'weapon', trained: !inp.skills.length || id === undefined || (!!s && s.training !== 'untrained') };
}

/** The items whose appraisal the comparison needs and does not have: the pack's weapons, casters, armor and jewelry, and what you wear against them. */
export function gearToAppraise(inp: SellGearInput): number[] {
  const pack = candidates(inp.items);
  if (!pack.length) return [];
  const worn = inp.items.filter((i) => i.where === 'equipped' && (weaponKindOf(i) !== null || isArmorPiece(i) || (isTrinket(i) && pack.some((p) => isTrinket(p) && sameSlot(p, i)))));
  return [...worn, ...pack].filter((i) => !read(inp.appraisal(i.guid))).map((i) => i.guid);
}

/** The pack items to keep back, each with why (see the head of this file). */
export function gearKeeps(inp: SellGearInput): Map<number, string> {
  const out = new Map<number, string>();
  const unread = 'not appraised, so not compared with what you wear';
  const weapons = new Map<string, { name: string; refs: Weighed[]; pack: Weighed[] }>();
  // Armor by its own figures, in the rows wearCompare reads.
  const rows = inp.items.map((it): AgentItem => {
    const d = inp.appraisal(it.guid);
    if (!read(d) || d.int[PropertyInt.ArmorLevel] === undefined) return it;
    const { ownArmor: _o, ...rest } = it;
    return { ...rest, armorLevel: d.int[PropertyInt.ArmorLevel]!, ...ownArmorRow(d, isArmorPiece(it)) };
  });
  const pack = new Set(candidates(inp.items).map((i) => i.guid));
  // The same with each piece's own ordinary-level spell at work: "worse" only when it is worse that way too.
  const cast = rows.map((it) => (it.spellArmor && ownAl(it) != null ? { ...it, ownArmor: ownAl(it)! + it.spellArmor } : it));
  const trinkets: Array<{ it: AgentItem; mine: boolean; has: string[]; tier: number }> = [];
  const armor: Array<{ it: AgentItem; tier: number; why: string }> = [];
  for (const it of rows) {
    const d = inp.appraisal(it.guid);
    const kind = weaponKindOf(it);
    const mine = pack.has(it.guid);
    if (isTrinket(it)) {
      if (!mine && bulkKeepReason(it) === null) continue;
      if (!read(d)) { if (mine) out.set(it.guid, unread); continue; }
      trinkets.push({ it, mine, has: cantrips(d), tier: cantripTier(d) });
    } else if (kind) {
      // What stays whatever this says (in hand, worn this session, on the shortcut bar) is what the rest is held against.
      if (!mine && bulkKeepReason(it) === null) continue;
      if (!read(d)) { if (mine) out.set(it.guid, unread); continue; }
      if (mine && !canUse(it)) continue;
      const skill = skillOf(it, d, kind, inp);
      if (mine && !skill.trained) continue;
      const g = weapons.get(skill.key) ?? { name: skill.name, refs: [], pack: [] };
      weapons.set(skill.key, g);
      (mine ? g.pack : g.refs).push({ it, figures: weaponFigures(it, d, kind, inp), marks: marks(d) });
    } else if (mine) {
      if (!read(d)) { out.set(it.guid, unread); continue; }
      if (!canUse(it)) continue;
      const c = wearCompare(it, rows);
      const tier = cantripTier(d);
      const spell = c?.verdict === 'worse' && !!it.spellArmor && wearCompare(cast.find((x) => x.guid === it.guid)!, cast)?.verdict !== 'worse';
      if (!c || (tier === 0 && !spell && ((c.verdict === 'worse' && !c.against?.more.length) || (c.verdict === 'same' && !(it.armorLevel ?? 0))))) continue;
      const why = c.verdict === 'unknown' ? (c.unappraised.length ? 'what you wear there is not appraised, so not compared' : rows.some((x) => ownAl(x) === null) ? "not compared with what you wear: an armor level has spells in it and this server doesn't say how much" : 'not compared with what you wear')
        : c.verdict === 'worse' && tier === 0 ? (spell ? 'less armor than you wear there, but not with its own spell at work' : `less armor than you wear there, but more against ${c.against!.more.join(', ')}`)
        : c.verdict === 'worse' ? `less armor than you wear there, but it has ${['', 'a major', 'an epic', 'a legendary'][tier]} cantrip`
          : c.verdict === 'better' ? 'better armor than what you wear there' : c.verdict === 'same' ? 'as good as what you wear there' : 'better than what you wear on some parts, worse on others';
      armor.push({ it, tier, why });
    }
  }
  for (const g of weapons.values()) {
    for (const w of g.pack) {
      if (g.refs.some((r) => { const o = over(w, r); return !o.up && o.down; })) continue;
      // Of the pack's own: beaten by another, or the same as one before it.
      if (g.pack.some((r) => { if (r === w) return false; const o = over(w, r); return !o.up && (o.down || g.pack.indexOf(r) < g.pack.indexOf(w)); })) continue;
      const hand = g.refs.find((r) => r.it.where === 'equipped') ?? g.refs[0];
      const up = hand ? over(w, hand).up : null;
      out.set(w.it.guid, hand ? `not clearly worse than your ${hand.it.name}: ${up ?? 'the same figures'}` : `the best ${g.name} you carry and could use, with none in hand`);
    }
  }
  for (const t of trinkets) {
    if (!t.mine || !t.has.length) continue;
    // Its cantrips are had already: from what stays anyway, or from another of the pack's that has more, or came first.
    const had = trinkets.some((o) => o !== t && sameSlot(t.it, o.it) && t.has.every((s) => o.has.includes(s))
      && (canUse(o.it) || !canUse(t.it)) && (!o.mine || (canUse(o.it) && !canUse(t.it)) || o.has.length > t.has.length || trinkets.indexOf(o) < trinkets.indexOf(t)));
    if (!had) out.set(t.it.guid, `it has ${['', 'a major', 'an epic', 'a legendary'][t.tier]} cantrip (${t.has.join(', ')}) nothing you wear there has${canUse(t.it) ? '' : `; not yours to wear yet: ${(t.it.wieldReqs ?? []).filter((q) => q.met === false).map((q) => q.text).join(', ')}`}`);
  }
  for (const a of armor) {
    // One whose own level can't be told is beaten by none, and beats none.
    const lvl = (x: AgentItem): number => { const v = ownAl(x); return v === null ? NaN : v ?? 0; };
    const al = lvl(a.it);
    const beaten = armor.some((b) => b !== a && b.it.validLocations === a.it.validLocations && b.tier >= a.tier && (lvl(b.it) > al || (lvl(b.it) === al && (b.tier > a.tier || armor.indexOf(b) < armor.indexOf(a)))));
    if (!beaten) out.set(a.it.guid, a.why);
  }
  return out;
}
