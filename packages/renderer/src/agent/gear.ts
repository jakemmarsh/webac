/**
 * The paperdoll as text: every gear slot with what is worn there or EMPTY, and what a pack item would do if worn.
 * Information, not a decision (docs/agent-play.md, "What a player sees that the agent is told"): a player sees bare
 * hands on the paperdoll and reads an item's Armor Level off its examine window; the agent reads this.
 *
 * Data, all from the client's own object data (the same in every era: AC1999's ObjectCreate carries ValidLocations,
 * Location and Priority, its appraisal ArmorLevel 28; Objects1999.ts / Inventory1999.ts):
 *  - EquipMask (ACE ACE.Entity/Enum/EquipMask.cs): where an item goes (ValidLocations) and where it is worn
 *    (CurrentWieldedLocation). Clothing goes in the *Wear bits, armor in the *Armor bits, so a shirt and a breastplate
 *    are worn together; anything overlapping a worn item's bits replaces it (ACE Player_Inventory.TryEquipObject).
 *  - CoverageMask (ClothingPriority, ACE CoverageMask.cs): which body parts it covers. ACE Creature_BodyPart
 *    GetArmorLayers adds the ArmorLevel of every worn Clothing whose ClothingPriority overlaps the part that was hit.
 *  - ArmorLevel (PropertyInt 28) from the appraisal. The number a server sends has the item's enchantments in it; what
 *    is held against another piece is the item's own (ownFigures.ts, AgentItem.ownArmor), never one buffed and one not.
 */
import { PROTECTIONS } from './ownFigures.ts';
import type { AgentItem } from './types.ts';

interface BodyPart {
  name: string;
  /** CoverageMask bits for this part (under- and outerwear). */
  cov: number;
  /** EquipMask bits that put an item on this part: the clothing (under) bit and, where there is one, the armor bit. */
  wear: number;
  armor: number;
  /** What a player calls the thing that goes here, for "no gloves". */
  thing: string;
}

/** The paperdoll's body slots, in retail's ClothingPriorityToString order (AppraisalSystem @ 005b4f30). */
export const BODY_PARTS: readonly BodyPart[] = [
  { name: 'head', cov: 0x4000, wear: 0x1, armor: 0, thing: 'helm or hat' },
  { name: 'chest', cov: 0x8 | 0x400, wear: 0x2, armor: 0x200, thing: 'chest armor' },
  { name: 'abdomen', cov: 0x10 | 0x800, wear: 0x4, armor: 0x400, thing: 'abdomen armor' },
  { name: 'upper arms', cov: 0x20 | 0x1000, wear: 0x8, armor: 0x800, thing: 'upper arm armor' },
  { name: 'lower arms', cov: 0x40 | 0x2000, wear: 0x10, armor: 0x1000, thing: 'bracers' },
  { name: 'hands', cov: 0x8000, wear: 0x20, armor: 0, thing: 'gloves' },
  { name: 'upper legs', cov: 0x2 | 0x100, wear: 0x40, armor: 0x2000, thing: 'upper leg armor' },
  { name: 'lower legs', cov: 0x4 | 0x200, wear: 0x80, armor: 0x4000, thing: 'greaves' },
  { name: 'feet', cov: 0x10000, wear: 0x100, armor: 0, thing: 'boots' },
];

/** Every EquipMask bit that dresses the body (HeadWear 0x1 … LowerLegArmor 0x4000). */
export const BODY_BITS = 0x7fff;

interface OtherSlot {
  name: string;
  /** Its EquipMask bits; a group of one-of slots (the two rings) lists each. */
  bits: number[];
  /** Shown only when something is worn there or a pack item fits it (later eras' cloak, trinket, sigil slots). */
  optional?: boolean;
}

/** The paperdoll's other slots (EquipMask). A weapon of any kind takes the one weapon hand. */
const OTHER_SLOTS: readonly OtherSlot[] = [
  { name: 'neck', bits: [0x8000] },
  { name: 'wrists', bits: [0x10000, 0x20000] },
  { name: 'rings', bits: [0x40000, 0x80000] },
  { name: 'shield', bits: [0x200000] },
  { name: 'weapon', bits: [0x100000 | 0x400000 | 0x1000000 | 0x2000000] },
  { name: 'ammo', bits: [0x800000] },
  { name: 'cloak', bits: [0x8000000], optional: true },
  { name: 'trinket', bits: [0x4000000], optional: true },
  { name: 'sigils', bits: [0x10000000, 0x20000000, 0x40000000], optional: true },
];

const worn = (items: readonly AgentItem[]): AgentItem[] => items.filter((i) => i.where === 'equipped');

const SHIELD_BIT = 0x200000;
/**
 * The wielded weapon that takes the shield hand too, or null: a caster (ItemType Caster 0x8000: an orb, wand or
 * staff, wielded Held 0x1000000), a two-handed weapon (TwoHanded 0x2000000), or a launcher (MissileWeapon 0x400000
 * with an AmmoType; a thrown weapon has none). Retail's BlocksUseOfShield @ 0055d3e0 (AutoWield dequips a shield for
 * one of these), and ACE CheckWeaponCollision refuses a shield beside one: "The Large Round Shield can't be wielded"
 * with an Orb held (stream, 2026-10-15). AutoWield's shield branch doesn't check (retail), so the server answers.
 */
export function shieldHandTakenBy(items: readonly AgentItem[]): AgentItem | null {
  return worn(items).find((w) => {
    const m = w.mask ?? 0;
    if (m & 0x2000000) return true;
    if ((w.itemType ?? 0) & 0x8000) return true;
    return (m & 0x400000) !== 0 && (w.ammoType ?? 0) > 0;
  }) ?? null;
}

/** "Orb #800012ab (a caster)" */
function shieldBlockerText(b: AgentItem): string {
  const m = b.mask ?? 0;
  const what = (b.itemType ?? 0) & 0x8000 ? 'a caster' : m & 0x2000000 ? 'a two-handed weapon' : 'a bow or launcher';
  return `${b.name} #${b.guid.toString(16)} (${what})`;
}

/** Why a shield can't go on now (the weapon that takes its hand), or null. */
export function shieldRefusal(it: AgentItem, items: readonly AgentItem[]): string | null {
  const vl = it.validLocations ?? 0;
  if (!(vl & SHIELD_BIT) || (vl & (0x100000 | 0x400000 | 0x1000000 | 0x2000000))) return null;
  const b = shieldHandTakenBy(items);
  return b ? `your ${shieldBlockerText(b)} takes the shield hand too, and the server refuses a shield beside it; equip a one-handed weapon first (it replaces the ${b.name}), then the shield` : null;
}

/** The tab knows gear slots (an older tab's items carry no EquipMask numbers). */
export function hasGearData(items: readonly AgentItem[]): boolean {
  return items.some((i) => (i.where === 'equipped' && i.mask !== undefined) || i.validLocations !== undefined);
}

/** The body parts an item covers: its ClothingPriority when sent, else the parts its EquipMask bits dress. */
function partsOf(it: AgentItem, mask: number): BodyPart[] {
  if (it.coverage) {
    const byCov = BODY_PARTS.filter((p) => (it.coverage! & p.cov) !== 0);
    if (byCov.length) return byCov;
  }
  return BODY_PARTS.filter((p) => (mask & (p.wear | p.armor)) !== 0);
}

/**
 * An item's armor level as text. A number only when an appraisal gave one; "no armor level" only when an appraisal
 * that succeeded gave none (clothing); otherwise "AL not appraised", never a 0 or a "?" that reads as one: after a
 * reload of the tab every worn piece read "(no armor level)" and Slippers "AL 0" compared equal to boots nothing had
 * appraised (AC1999, prod 2026-12-20). A failed appraisal (the AC1999 server's skill roll) says so.
 */
export function alLabel(it: AgentItem): string {
  if (it.armorLevel !== undefined) {
    const own = ownAl(it)!, spell = it.spellArmor ? `, +${it.spellArmor} from its own spell while worn` : '';
    if (it.ownArmor === null) return `AL ${it.armorLevel} with spells on it, its own can't be told${spell}`;
    if (own === it.armorLevel) return `AL ${own}${spell}`;
    return `AL ${own}, ${own < it.armorLevel ? `${it.armorLevel} with the spells on it now` : `shown as ${it.armorLevel} now`}${spell}`;
  }
  if (it.appraised) return 'no armor level';
  return it.appraisalFailed ? 'AL not appraised: your last appraisal of it failed (ac_appraise tries again)' : 'AL not appraised';
}
const alText = alLabel;
/** The armor level one piece is held against another by: without the spells cast on it. Undefined: none known; null: it can't be told. */
export const ownAl = (it: AgentItem): number | null | undefined => (it.ownArmor !== undefined ? it.ownArmor : it.armorLevel);
/** Spells change what one of these shows, so a comparison says which figures it used. */
const spelled = (items: readonly AgentItem[]): boolean => items.some((i) => i.ownArmor !== undefined);

/** "Leather Gauntlets #80000d74" */
const tag = (it: AgentItem): string => `${it.name} #${it.guid.toString(16)}`;

export interface GearView {
  /** One line per slot. */
  lines: string[];
  /** Body parts nothing covers. */
  emptyParts: string[];
  /** Other slots with nothing in them (a ring hand counts once each). */
  emptyOther: string[];
  /** Two-layer body parts with only clothing on them (a shirt, no armor over it). */
  clothingOnly: string[];
  /** Slots with an EMPTY place and the pack items that would go there ("Chevron Cloak #…"). */
  packFills: Array<{ slot: string; items: string[] }>;
  /** Worn armor (body pieces and a shield) whose armor level is unknown: never appraised. */
  unknownArmor: string[];
}

/** The paperdoll as text lines. */
export function gearView(items: readonly AgentItem[]): GearView {
  const on = worn(items);
  const lines: string[] = [];
  const emptyParts: string[] = [];
  const clothingOnly: string[] = [];
  const packFills: Array<{ slot: string; items: string[] }> = [];
  const unknownArmor = new Set<AgentItem>();
  const described = new Set<number>();
  const pad = (s: string): string => `${s}:`.padEnd(12);
  for (const part of BODY_PARTS) {
    const here = on.filter((w) => partsOf(w, w.mask ?? 0).includes(part));
    if (!here.length) {
      emptyParts.push(part.name);
      const fits = items.filter((i) => i.where !== 'equipped' && ((i.validLocations ?? 0) & BODY_BITS) !== 0 && partsOf(i, i.validLocations ?? 0).includes(part));
      lines.push(`  ${pad(part.name)}EMPTY${fits.length ? `  (in your pack: ${fits.map(tag).join(', ')})` : ''}`);
      if (fits.length) packFills.push({ slot: part.name, items: fits.map(tag) });
      continue;
    }
    for (const w of here) if (w.armorLevel === undefined && !w.appraised) unknownArmor.add(w);
    const bits = here.map((w) => {
      if (described.has(w.guid)) return `${w.name} (above)`;
      described.add(w.guid);
      const parts = partsOf(w, w.mask ?? 0).map((p) => p.name);
      const al = w.armorLevel !== undefined || w.appraised ? alLabel(w) : `${alLabel(w)} (ac_appraise it)`;
      return `${tag(w)} (${al}${parts.length > 1 ? `; covers ${parts.join(', ')}` : ''})`;
    });
    // A part with two layers and only clothing on it (a shirt, no armor over it).
    const onlyUnder = part.armor !== 0 && here.every((w) => ((w.mask ?? 0) & part.armor) === 0 && ((w.coverage ?? 0) & part.cov & ~0xff) === 0);
    if (onlyUnder) clothingOnly.push(part.name);
    lines.push(`  ${pad(part.name)}${bits.join(' + ')}${onlyUnder ? '  (clothing only: no armor over it)' : ''}`);
  }
  const emptyOther: string[] = [];
  for (const slot of OTHER_SLOTS) {
    const cells = slot.bits.map((b) => on.find((w) => ((w.mask ?? 0) & b) !== 0));
    const anyBits = slot.bits.reduce((a, b) => a | b, 0);
    const fits = items.filter((i) => i.where !== 'equipped' && ((i.validLocations ?? 0) & anyBits) !== 0);
    if (slot.optional && !cells.some(Boolean) && !fits.length) continue;
    // An empty shield slot beside a caster, two-hander or launcher is not free: that weapon takes the hand.
    const blocker = slot.name === 'shield' && !cells.some(Boolean) ? shieldHandTakenBy(items) : null;
    if (blocker) {
      lines.push(`  ${pad(slot.name)}none: your ${shieldBlockerText(blocker)} takes this hand too (no shield beside it)`);
      continue;
    }
    const empties = cells.filter((c) => !c).length;
    if (empties) emptyOther.push(slot.name);
    if (empties && fits.length) packFills.push({ slot: slot.name, items: fits.map(tag) });
    if (slot.name === 'shield') for (const c of cells) if (c && c.armorLevel === undefined && !c.appraised) unknownArmor.add(c);
    // Two rings show "Copper Ring #…, EMPTY"; a shield its armor level.
    const display = cells.map((c) => (c ? (c.armorLevel !== undefined ? `${tag(c)} (${alLabel(c)})` : tag(c)) : 'EMPTY')).join(', ');
    lines.push(`  ${pad(slot.name)}${display}${empties && fits.length ? `  (in your pack: ${fits.map(tag).join(', ')})` : ''}`);
  }
  return { lines, emptyParts, emptyOther, clothingOnly, packFills, unknownArmor: [...unknownArmor].map((w) => w.name) };
}

/** What wearing a pack item would do: the slots it fills (EMPTY ones named), what it replaces, armor levels, requirements. */
export function gearNote(it: AgentItem, items: readonly AgentItem[]): string {
  const vl = it.validLocations ?? 0;
  if (!vl || it.where === 'equipped') return '';
  const on = worn(items);
  const out: string[] = [];
  let armorish = false;
  if (vl & BODY_BITS) {
    armorish = true;
    // Clothing and armor are worn on all their bits at once (ACE: ValidLocations is the wielded location).
    const parts = partsOf(it, vl);
    const bare = parts.filter((p) => !on.some((w) => partsOf(w, w.mask ?? 0).includes(p))).map((p) => p.name);
    const replaced = on.filter((w) => ((w.mask ?? 0) & vl) !== 0);
    out.push(`covers ${parts.map((p) => p.name).join(', ')}`);
    if (bare.length) out.push(`fills your EMPTY ${bare.join(', ')}`);
    if (replaced.length) {
      out.push(`replaces your ${replaced.map((w) => `${tag(w)} (${alText(w)})`).join(', ')}`);
      // Taking off a robe for a breastplate bares the rest of what the robe covered.
      const kept = on.filter((w) => !replaced.includes(w));
      const bared = BODY_PARTS.filter((p) => replaced.some((w) => partsOf(w, w.mask ?? 0).includes(p)) && !parts.includes(p) && !kept.some((w) => partsOf(w, w.mask ?? 0).includes(p)));
      if (bared.length) out.push(`leaves bare: ${bared.map((p) => p.name).join(', ')}`);
    }
    else if (!bare.length) out.push('worn alongside what you have on (its slots are free)');
  } else {
    const groups = OTHER_SLOTS.filter((s) => s.bits.some((b) => (vl & b) !== 0));
    for (const g of groups) {
      const cells = g.bits.filter((b) => (vl & b) !== 0).map((b) => on.find((w) => ((w.mask ?? 0) & b) !== 0));
      const blocked = g.name === 'shield' ? shieldRefusal(it, items) : null;
      if (blocked) out.push(`can't go on now: ${blocked}`);
      else if (cells.some((c) => !c)) out.push(`fills your EMPTY ${g.name} slot`);
      else out.push(`replaces your ${[...new Set(cells.map((c) => tag(c!)))].join(' or ')}`);
      if (g.name === 'shield') armorish = true;
    }
  }
  if (armorish) {
    if (it.armorLevel !== undefined) {
      const vs = on.filter((w) => ((w.mask ?? 0) & vl) !== 0);
      const known = vs.filter((w) => w.armorLevel !== undefined);
      const num = (w: AgentItem): string => (ownAl(w) === null ? `${w.armorLevel} with spells on it (its own can't be told)` : String(ownAl(w)));
      out.push(`AL ${num(it)}${known.length ? ` vs your ${known.length === 1 && vs.length === 1 ? num(known[0]!) : known.map((w) => `${w.name} ${num(w)}`).join(', ')}` : ''}${spelled([it, ...known]) ? ' (without the spells cast on them)' : ''}`);
    } else if (!it.appraised) out.push('appraise it to see its armor level and wield requirements');
  } else if (!it.appraised) out.push('appraise it to see its wield requirements');
  for (const r of it.wieldReqs ?? []) out.push(`${r.text}${r.met === false ? ' (you do NOT meet it yet)' : r.met ? ' (you meet it)' : ''}`);
  return out.join('; ');
}

/**
 * The worn pieces a wear of `it` would take off: those whose ClothingPriority (coverage) shares a bit with its own, as
 * the wear is refused until they are off (retail AutoWearIsLegal @ 0055ef40: "You must remove your … to wear that";
 * AgentApi.equip takes each off first); for a piece, or a worn one, that sent no coverage, the EquipMask overlap stands
 * in (ACE Player_Inventory.TryEquipObject: an item on any of its slots comes off). A shield: whatever holds the shield
 * slot.
 */
export function wearReplaces(it: AgentItem, items: readonly AgentItem[]): AgentItem[] {
  const vl = it.validLocations ?? 0, cov = it.coverage ?? 0;
  return worn(items).filter((w) => w.guid !== it.guid && (cov && w.coverage ? (w.coverage & cov) !== 0 : ((w.mask ?? 0) & vl) !== 0));
}

/** A wearable armor piece or shield (clothing and armor on the body slots, or a shield): what {@link wearCompare} compares. */
export function isArmorPiece(it: AgentItem): boolean {
  const vl = it.validLocations ?? 0;
  if (vl & BODY_BITS) return true;
  return (vl & SHIELD_BIT) !== 0 && (vl & (0x100000 | 0x400000 | 0x1000000 | 0x2000000)) === 0;
}

export interface WearCompare {
  /** What wearing it would do, part by part, with the verdict. One line. */
  text: string;
  /** better / worse on every part it changes, the same, mixed, or unknown (an armor level not appraised yet, or one spells hide). */
  verdict: 'better' | 'worse' | 'same' | 'mixed' | 'unknown';
  /** The pieces whose armor level no appraisal has said yet (the new one, or worn ones on the parts it changes). */
  unappraised: AgentItem[];
  /** The damage types against which it gives a part more / less than now, where that is not what the armor levels say. */
  against?: { more: string[]; less: string[] };
}

/**
 * AGENT.gear-compare (2026-12-19) — a pack piece of armor or clothing against what is worn where it would go, by body
 * part: the armor on a part is the ArmorLevel of every worn piece covering it, added up (ACE Creature_BodyPart
 * GetArmorLayers; gear.ts header), so the comparison is that sum now against that sum with the piece on and what it
 * takes off ({@link wearReplaces}) gone. Armor levels are the appraisals', without the spells cast on the
 * pieces (ownFigures.ts); an appraised piece with none counts 0. With any of them not appraised, or enchanted by a server
 * that doesn't say by what, the verdict is "unknown" and those pieces are named: nothing is guessed. Where the pieces'
 * protections turn it round for a damage type (ACE Creature_BodyPart: armor level x protection, added up), that is said. Null for anything that is no armor piece, or already worn.
 * Information only: nothing is equipped.
 */
export function wearCompare(it: AgentItem, items: readonly AgentItem[]): WearCompare | null {
  if (it.where === 'equipped' || !isArmorPiece(it)) return null;
  const vl = it.validLocations ?? 0;
  const on = worn(items);
  const known = (x: AgentItem): boolean => x.armorLevel !== undefined || !!x.appraised;
  const al = (x: AgentItem): number => ownAl(x) ?? 0;
  const untold = (l: AgentItem[]): string => `not compared: ${l.map(tag).join(' and ')} ${l.length > 1 ? 'have' : 'has'} spells on ${l.length > 1 ? 'them' : 'it'}, and this server doesn't say how much of the armor level is theirs (its own is known once they wear off or from an appraisal before them)`;
  const head = `${tag(it)} (${alLabel(it)})`;
  if (!(vl & BODY_BITS)) {
    // A shield: one slot, its armor level against the one held.
    const held = on.filter((w) => ((w.mask ?? 0) & SHIELD_BIT) !== 0);
    const blocked = shieldRefusal(it, items);
    if (blocked) return { text: `${head}: can't go on now: ${blocked}`, verdict: 'unknown', unappraised: [] };
    if (!held.length) return { text: `${head}: your shield slot is EMPTY: wearing it adds a shield`, verdict: 'better', unappraised: known(it) ? [] : [it] };
    const un = [it, ...held].filter((x) => !known(x));
    if (un.length) return { text: `${head} against your ${held.map(tag).join(', ')}: not compared: no appraisal of ${un.map(tag).join(' and ')} yet (ac_appraise)`, verdict: 'unknown', unappraised: un };
    const veiled = [it, ...held].filter((x) => ownAl(x) === null);
    if (veiled.length) return { text: `${head} against your ${held.map((w) => `${tag(w)} (${alLabel(w)})`).join(', ')}: ${untold(veiled)}`, verdict: 'unknown', unappraised: [] };
    const was = held.reduce((t, w) => t + al(w), 0), d = al(it) - was;
    const verdict = d > 0 ? 'better' : d < 0 ? 'worse' : 'same';
    return { text: `${head} against your ${held.map((w) => `${tag(w)} (${alLabel(w)})`).join(', ')}: ${d > 0 ? `BETTER by ${d}` : d < 0 ? `WORSE by ${-d}` : 'the same armor level'}${spelled([it, ...held]) ? ', without the spells cast on them' : ''}`, verdict, unappraised: [] };
  }
  const mine = partsOf(it, vl);
  const off = wearReplaces(it, items);
  const kept = on.filter((w) => !off.includes(w));
  const covers = (w: AgentItem, p: BodyPart): boolean => partsOf(w, w.mask ?? 0).includes(p);
  const parts = BODY_PARTS.filter((p) => mine.includes(p) || off.some((w) => covers(w, p)));
  const touching = on.filter((w) => parts.some((p) => covers(w, p)));
  const un = [it, ...touching].filter((x) => !known(x));
  const offText = off.length ? `takes off ${off.map((w) => `${tag(w)} (${alLabel(w)}${partsOf(w, w.mask ?? 0).length > 1 ? `, covers ${partsOf(w, w.mask ?? 0).map((p) => p.name).join(' + ')}` : ''})`).join(' and ')}` : 'takes nothing off';
  const bare = parts.filter((p) => !mine.includes(p) && !kept.some((w) => covers(w, p))).map((p) => p.name);
  const bareText = bare.length ? `; would leave BARE: ${bare.join(', ')}` : '';
  const what = `${head} covers ${mine.map((p) => p.name).join(' + ')}; wearing it ${offText}`;
  if (un.length) return { text: `${what}${bareText}; armor not compared: no appraisal of ${un.map(tag).join(' and ')} yet (ac_appraise)`, verdict: 'unknown', unappraised: un };
  const veiled = [it, ...touching].filter((x) => ownAl(x) === null);
  if (veiled.length) return { text: `${what}${bareText}; armor ${untold(veiled)}`, verdict: 'unknown', unappraised: [] };
  const rows = parts.map((p) => {
    const before = on.filter((w) => covers(w, p)).reduce((t, w) => t + al(w), 0);
    const after = kept.filter((w) => covers(w, p)).reduce((t, w) => t + al(w), 0) + (mine.includes(p) ? al(it) : 0);
    return { name: p.name, before, after };
  });
  const up = rows.filter((r) => r.after > r.before), down = rows.filter((r) => r.after < r.before);
  const verdict = up.length && !down.length ? 'better' : down.length && !up.length ? 'worse' : !up.length && !down.length ? 'same' : 'mixed';
  const byPart = rows.map((r) => `${r.name} ${r.before} → ${r.after}`).join(', ');
  const say = verdict === 'better' ? 'BETTER on every part it changes'
    : verdict === 'worse' ? 'WORSE on every part it changes'
      : verdict === 'same' ? 'the same armor on every part'
        : `MIXED: better on ${up.map((r) => r.name).join(', ')}; worse on ${down.map((r) => r.name).join(', ')}`;
  // The same sums per damage type, where every piece with armor told its protections.
  const more: string[] = [], less: string[] = [];
  if ([it, ...touching].every((x) => !al(x) || x.protections)) {
    PROTECTIONS.forEach(([, name], n) => {
      const vs = (x: AgentItem): number => (al(x) ? al(x) * (x.protections![n] ?? NaN) : 0);
      const by = parts.map((p) => {
        const before = on.filter((w) => covers(w, p)).reduce((t, w) => t + vs(w), 0);
        const after = kept.filter((w) => covers(w, p)).reduce((t, w) => t + vs(w), 0) + (mine.includes(p) ? vs(it) : 0);
        return { part: p.name, before, after, d: Math.round(after) - Math.round(before) };
      });
      const best = by.filter((r) => r.d > 0).sort((a, b) => b.d - a.d)[0], worst = by.filter((r) => r.d < 0).sort((a, b) => a.d - b.d)[0];
      if (best && !up.length) more.push(`${name} (${best.part} ${Math.round(best.before)} → ${Math.round(best.after)})`);
      if (worst && !down.length) less.push(`${name} (${worst.part} ${Math.round(worst.before)} → ${Math.round(worst.after)})`);
    });
  }
  const sway = [...(more.length ? [`more against ${more.join(', ')}`] : []), ...(less.length ? [`less against ${less.join(', ')}`] : [])].join('; ');
  const plain = spelled([it, ...touching]) ? ', without the spells cast on them' : '';
  return {
    text: `${what}${bareText}; armor by part (everything covering it, added up${plain}): ${byPart}: ${say}${sway ? `; with their protections counted, ${sway}` : ''}`,
    verdict, unappraised: [], ...(sway ? { against: { more, less } } : {}),
  };
}

/** The observe line's facts: bare body parts, and pack items that would cover one. */
export function gearEmptyFacts(items: readonly AgentItem[]): { slots: string[]; packFits: string[] } | null {
  if (!items.some((i) => i.where === 'equipped' && i.mask !== undefined)) return null;
  const on = worn(items);
  const bare = BODY_PARTS.filter((p) => !on.some((w) => partsOf(w, w.mask ?? 0).includes(p)));
  if (!bare.length) return null;
  const packFits = items.filter((i) => i.where !== 'equipped' && ((i.validLocations ?? 0) & BODY_BITS) !== 0 && partsOf(i, i.validLocations ?? 0).some((p) => bare.includes(p)));
  return { slots: bare.map((p) => p.name), packFits: packFits.map((i) => i.name) };
}

/** "no gloves (hands), no boots (feet)" */
export function emptySlotsText(slots: readonly string[]): string {
  return slots.map((s) => { const p = BODY_PARTS.find((b) => b.name === s); return p ? `no ${p.thing} (${s})` : `nothing on ${s}`; }).join(', ');
}

/** Jewelry slots (neck, wrists, rings): an empty one is a gap too, though no body part goes bare for it. */
const JEWELRY = new Set(['neck', 'wrists', 'rings']);

/**
 * The gaps by name, one fact each: bare body parts, clothing-only parts, empty jewelry slots. The same words in the
 * gear view's `gaps:` line and the stream opening's readiness block, so a gap reads the same wherever it is seen.
 */
export function gearGapTexts(v: GearView): string[] {
  const out: string[] = [];
  if (v.emptyParts.length) out.push(`nothing worn: ${emptySlotsText(v.emptyParts)}`);
  if (v.clothingOnly.length) out.push(`clothing only, no armor over it: ${v.clothingOnly.join(', ')}`);
  const jewelry = v.emptyOther.filter((s) => JEWELRY.has(s));
  if (jewelry.length) out.push(`no jewelry on: ${jewelry.join(', ')}`);
  return out;
}

/**
 * The equipment view: the gaps by name, the paperdoll's slots, each wearable pack item's note, then your corpses
 * (`corpses`: AgentApi.corpsesLine, what the last deaths took and where it lies).
 */
export function formatGear(items: readonly AgentItem[], opts: { packList?: boolean; corpses?: string | null } = {}): string {
  if (!hasGearData(items)) {
    return items.some((i) => i.where === 'equipped')
      ? '(this game tab is an older version and does not say which slots items are in: reload it to see the gear slots)'
      : '(nothing worn, and no item says where it can be worn)';
  }
  const v = gearView(items);
  const gaps = gearGapTexts(v);
  const out = [
    ...(gaps.length ? [`gaps: ${gaps.join('; ')}`] : []),
    'gear (the paperdoll; armor levels from your appraisals, held against each other without the spells cast on them; a body part\'s armor is the AL of everything covering it, added up):', ...v.lines,
  ];
  const wearable = items.filter((i) => i.where !== 'equipped' && i.validLocations);
  if (wearable.length && opts.packList !== false) {
    out.push('wearable in your pack:');
    for (const it of wearable) out.push(`  #${it.guid.toString(16)} ${it.name}: ${gearNote(it, items)}`);
  }
  if (opts.corpses) out.push(opts.corpses);
  return out.join('\n');
}

/**
 * A mage with nothing to cast through: a trained or specialized magic school and no caster (ItemType 0x8000: a wand,
 * staff or orb) wielded, where the era's client needs one for magic mode (end of retail's CompatibleCombatMode
 * @ 0056a580; not 1999's). Says whether one is in the pack. Null when there is nothing to say, or the items carry no
 * item types to tell. Arcanist owned none and learned it from a refused heal (2026-10-16).
 */
export function casterGap(items: readonly AgentItem[] | null, trainedMagic: boolean, needsCaster: boolean): string | null {
  if (!items || !trainedMagic || !needsCaster || !items.some((i) => i.itemType !== undefined)) return null;
  const isCaster = (i: AgentItem): boolean => ((i.itemType ?? 0) & 0x8000) !== 0;
  if (items.some((i) => i.where === 'equipped' && isCaster(i))) return null;
  const inPack = items.find((i) => i.where !== 'equipped' && isCaster(i));
  return `no wand, staff or orb wielded: you can't enter magic mode or cast without one; ${inPack
    ? `${inPack.name} is in your pack: wield it (ac_equip ${inPack.name})`
    : 'you carry none: buy one (./world-query sells "Wand", or an Archmage or magic shop)'}`;
}

/**
 * After an equip: what the swap did to your armor, before you have to find out from the paperdoll. Each piece it took
 * off against the new one (armor levels when appraised, the parts each covers), and every body part it left with
 * nothing on, or with clothing only where armor was. Arcanist's corpse greaves (lower legs only) took off his Platemail
 * Leggings (upper and lower legs) and left his upper legs in Trousers alone, and his corpse Gloves (AL 218) took off
 * Leather Gauntlets (AL 280); he found out by ac_gear and two appraisals, swapped back in peace mode beside Tusker
 * Liberators and died mid-swap (Tusker Habitat 0x5B47, 2026-10-17 22:18:55–22:19:08Z). '' when nothing came off and
 * nothing went bare.
 */
export function equipSwapText(guid: number, before: readonly AgentItem[], after: readonly AgentItem[]): string {
  const onBefore = worn(before);
  const onAfter = worn(after);
  const put = onAfter.find((i) => i.guid === guid) ?? after.find((i) => i.guid === guid);
  const off = onBefore.filter((b) => b.guid !== guid && !onAfter.some((a) => a.guid === b.guid));
  const lines: string[] = [];
  const body = (it: AgentItem): boolean => ((it.mask ?? 0) & BODY_BITS) !== 0 || ((it.validLocations ?? 0) & BODY_BITS) !== 0;
  const parts = (it: AgentItem): string[] => partsOf(it, it.mask ?? it.validLocations ?? 0).map((p) => p.name);
  const al = alLabel;
  const desc = (it: AgentItem): string => { const ps = parts(it); return `${tag(it)} (${al(it)}${ps.length ? `, covers ${ps.join(' + ')}` : ''})`; };
  const armorOff = off.filter(body);
  if (put && body(put) && armorOff.length) {
    lines.push(`taking off ${armorOff.map(desc).join(' and ')} for ${desc(put)}`);
    const known = armorOff.filter((o) => o.armorLevel !== undefined);
    const veiled = [put, ...known].filter((o) => ownAl(o) === null);
    if (put.armorLevel !== undefined && known.length === armorOff.length) {
      const was = known.reduce((t, o) => t + (ownAl(o) ?? 0), 0), now = ownAl(put) ?? 0;
      const diff = now - was;
      if (veiled.length) lines.push(`armor levels not compared: ${veiled.map(tag).join(' and ')} ${veiled.length > 1 ? 'have' : 'has'} spells on ${veiled.length > 1 ? 'them' : 'it'}, and this server doesn't say how much of the number is theirs`);
      else if (diff !== 0) lines.push(`armor level ${was} → ${now} where they overlap${spelled([put, ...known]) ? ', without the spells cast on them' : ''}: ${Math.abs(diff)} ${diff < 0 ? 'LESS' : 'more'}`);
    } else lines.push(`appraise ${[put, ...armorOff].filter((i) => i.armorLevel === undefined && !i.appraised).map(tag).join(' and ')} to compare armor levels (ac_appraise)`);
  }
  // Parts covered before and bare now; parts that had armor before and only clothing now.
  const covers = (on: AgentItem[], p: BodyPart): AgentItem[] => on.filter((w) => partsOf(w, w.mask ?? 0).includes(p));
  const armored = (w: AgentItem, p: BodyPart): boolean => p.armor === 0 || ((w.mask ?? 0) & p.armor) !== 0 || ((w.coverage ?? 0) & p.cov & ~0xff) !== 0;
  const bare: string[] = [];
  const clothOnly: string[] = [];
  for (const p of BODY_PARTS) {
    const was = covers(onBefore, p), now = covers(onAfter, p);
    if (was.length && !now.length) bare.push(p.name);
    else if (p.armor !== 0 && was.some((w) => armored(w, p)) && now.length && !now.some((w) => armored(w, p))) clothOnly.push(`${p.name} (only ${[...new Set(now.map((w) => w.name))].join(', ')})`);
  }
  if (bare.length) lines.push(`leaves your ${bare.join(', ')} with nothing on`);
  if (clothOnly.length) lines.push(`leaves your ${clothOnly.join(', ')} with no armor`);
  return lines.join('\n  ');
}
