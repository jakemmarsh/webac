/**
 * AGENT.preset-routines (2026-12-24): which preset hunt (shared routines/presets.ts) suits what you hold, and the preset
 * fitted to it before it runs. What fits it:
 * - your weapon named on the Monsters tab, with the shield or off-hand weapon you wear beside it, so the macro neither
 *   picks another weapon by its own ladder nor takes the off-hand off;
 * - your own kits, drinks and mana stones on the Consumables tab;
 * - for an archer, a rule that stops the run when no ammunition its launcher takes is left;
 * - for a fighter who also knows self buffs and carries a wand, the wand listed and buffing on (a hybrid).
 * Decided from the wielded weapon, the trained skills and examinations: the era's own data, no class or era table.
 */
import { presetName, type LootRule, type PlanSkill, type PresetName, type RoutineProfile, type VtItemEntry } from '@ac/shared';
import type { AgentItem } from './types.ts';
import { ammoInUse, spareAmmo, wieldedMissile } from './ammo.ts';
import { generateLoadout } from './macro/defaultLoadout.ts';
import { carriedWeaponKind, wieldedWeapon, wornShield, type WieldedKind } from './macro/wieldedWeapon.ts';

export interface PresetGear {
  items: AgentItem[];
  skills: PlanSkill[];
  /** Whether you know a self buff you land at least half the time. */
  knowsBuffs: boolean;
  /** An item's examined int properties, when it has been examined. */
  examined: (guid: number) => Record<number, number> | undefined;
}

const KIND_OF: Record<PresetName, WieldedKind> = { 'melee-hunt': 'melee', 'archer-hunt': 'missile', 'mage-hunt': 'caster' };
const PRESET_OF: Record<WieldedKind, PresetName> = { melee: 'melee-hunt', missile: 'archer-hunt', caster: 'mage-hunt' };
const WORD: Record<WieldedKind, string> = { melee: 'melee weapon', missile: 'bow, crossbow or thrown weapon', caster: 'wand, staff or orb' };
/** Thrown weapons carry less far than a bow's arrow (m): Monster Range and Approach for them. */
const THROWN_RANGE = { AttackDistance: 18, ApproachDistance: 30 };
const PROP_WEAPON_SKILL = 48;

const trainedIn = (g: PresetGear, ...names: string[]): boolean => g.skills.some((s) => s.training !== 'untrained' && names.includes(s.name));
const attackMagic = (g: PresetGear): boolean => trainedIn(g, 'War Magic', 'Void Magic');
/** The weapon's own skill is trained (unknown until examined: taken as trained). */
const canUse = (g: PresetGear, i: AgentItem, kind: WieldedKind): boolean => {
  if (kind === 'caster') return attackMagic(g) || trainedIn(g, 'Life Magic');
  const skill = g.examined(i.guid)?.[PROP_WEAPON_SKILL];
  return skill === undefined || g.skills.some((s) => s.id === skill && s.training !== 'untrained');
};

/** The preset for what you hold and are trained in, and why; null with nothing to fight with. */
export function pickPreset(g: PresetGear): { preset: PresetName; why: string } | null {
  const held = wieldedWeapon(g.items);
  if (held && (held.kind !== 'caster' || attackMagic(g))) return { preset: PRESET_OF[held.kind], why: `you hold ${held.item.name}` };
  // Nothing in hand, or a wand with no attack magic trained: the best carried weapon you are trained for.
  for (const kind of (attackMagic(g) ? ['caster', 'missile', 'melee'] : ['missile', 'melee']) as WieldedKind[]) {
    const i = g.items.find((x) => x !== held?.item && x.where !== 'equipped' && carriedWeaponKind(x) === kind && canUse(g, x, kind)
      // A launcher with nothing to shoot is no weapon.
      && (kind !== 'missile' || thrown(x) || g.items.some((a) => a !== x && isAmmoFor(x, a))));
    if (i) return { preset: PRESET_OF[kind], why: `${held ? `you hold ${held.item.name} with no attack magic trained` : 'your hands are empty'}, and ${i.name} is in your pack` };
  }
  return null;
}

const thrown = (i: AgentItem): boolean => !i.ammoType && (i.stack ?? 1) >= 1 && carriedWeaponKind(i) === 'missile';
const isAmmoFor = (launcher: AgentItem, a: AgentItem): boolean => !!launcher.ammoType && a.ammoType === launcher.ammoType && carriedWeaponKind(a) === null;

export interface PresetFit { profile: RoutineProfile; said: string[] }

/** The preset fitted to you, with what was decided; or why it can't run. `set`: the caller's own settings, which win over the fit's. */
export function fitPreset(given: RoutineProfile, word: string, g: PresetGear, set: Record<string, string | number | boolean> = {}): PresetFit | { refused: string } {
  const name = presetName(word);
  if (!name) return { refused: `no preset "${word}" (melee-hunt, archer-hunt, mage-hunt)` };
  const kind = KIND_OF[name];
  const held = wieldedWeapon(g.items);
  const weapon = held?.kind === kind ? held.item
    : g.items.find((i) => i.where !== 'equipped' && carriedWeaponKind(i) === kind && canUse(g, i, kind) && (kind !== 'missile' || thrown(i) || g.items.some((a) => a !== i && isAmmoFor(i, a))));
  if (!weapon) {
    const pick = pickPreset(g);
    return { refused: `${name} needs a ${WORD[kind]} you can use, and you ${held ? `hold ${held.item.name}` : 'hold nothing'} with none in your pack${pick && pick.preset !== name ? `: try preset=${pick.preset} (${pick.why})` : ''}` };
  }
  if (kind === 'caster' && !attackMagic(g)) return { refused: 'mage-hunt needs War Magic or Void Magic trained: with neither, no attack spell of yours can kill' };

  const p = structuredClone(given);
  const said: string[] = [];
  const settings: Record<string, string | number | boolean> = { ...(p.settings ?? {}) };
  const vt = p.vtank ?? (p.vtank = { monsters: [], items: [], consumables: [], excludedScarabs: [], extraBuffs: [], blacklistedBuffs: [] });
  const items: VtItemEntry[] = [{ name: weapon.name, id: weapon.guid >>> 0 }];
  // What is worn in the off hand stays there (a shield, or a second weapon).
  const off = held?.item === weapon ? wornShield(g.items) : undefined;
  if (off) items.push({ name: off.name, id: off.guid >>> 0 });
  const row = vt.monsters[0];
  if (row) {
    row.weapon = weapon.name; row.weaponId = weapon.guid >>> 0;
    if (off) { row.offhand = off.name; row.offhandId = off.guid >>> 0; }
  }
  said.push(`fights with ${weapon.name}${off ? ` and ${off.name}` : ''}, within ${holdMeters(p)} m of here`);

  // A fighter with a wand and self buffs of its own: buffed as VirindiTank would, then back to the weapon.
  if (kind !== 'caster' && g.knowsBuffs) {
    const wand = g.items.find((i) => i.where !== 'equipped' && carriedWeaponKind(i) === 'caster');
    if (wand) {
      items.push({ name: wand.name, id: wand.guid >>> 0 });
      settings.EnableBuffing = true;
      p.modules = { ...p.modules, buffs: true };
      said.push(`keeps your own buffs up with ${wand.name}, between fights`);
    }
  }
  vt.items = items;

  const load = generateLoadout({ items: g.items.map((i) => ({ guid: i.guid, name: i.name, itemType: i.itemType, flags: i.objectDescFlags, ints: g.examined(i.guid) })), skills: g.skills });
  vt.consumables = [...new Set([...vt.consumables, ...load.consumables])];
  said.push(load.consumables.length ? `heals and restores with ${load.consumables.join(', ')}` : 'no healing kit or potion in your pack to restore with');

  if (kind === 'missile') {
    const launched = !!weapon.ammoType;
    if (!launched) Object.assign(settings, THROWN_RANGE);
    const inHand = held?.item === weapon;
    const use = inHand ? ammoInUse(g.items) : null;
    const worn = inHand ? wieldedMissile(g.items).ammo : undefined;
    const spare = inHand ? spareAmmo(g.items, use) : g.items.filter((i) => isAmmoFor(weapon, i));
    const names = [...new Set([...(launched ? (worn ? [worn.name] : []) : [weapon.name]), ...spare.map((i) => i.name)])];
    const count = (launched ? worn?.stack ?? (worn ? 1 : 0) : weapon.stack ?? 1) + spare.reduce((n, i) => n + (i === weapon ? 0 : i.stack ?? 1), 0);
    if (!names.length) return { refused: `archer-hunt: nothing in your pack fits ${weapon.name}. Buy ammunition for it first` };
    const out = { label: 'Out of ammunition', when: names.map((n) => ({ kind: 'item-count-below' as const, item: n, count: 1 })), do: [{ kind: 'stop' as const }] };
    p.states[0]?.rules.unshift(out);
    const keep: LootRule = { label: 'Your ammunition', action: 'keep', match: { name: `^(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$` } };
    p.loot = [keep, ...p.loot];
    said.push(`${count.toLocaleString('en-US')} ${names.join(' / ')} to shoot; it stops when they are gone`);
  }
  p.settings = { ...settings, ...set };
  return { profile: p, said };
}

function holdMeters(p: RoutineProfile): number {
  for (const s of p.states) for (const r of s.rules) for (const a of r.do) if (a.kind === 'hold-position') return a.meters;
  return 0;
}
