/**
 * Preset hunts (AGENT.preset-routines, 2026-12-24): a macro hunter for each way of fighting, run in one call
 * (ac_routine action=run preset=melee-hunt | archer-hunt | mage-hunt) with no JSON written by hand. Each is a whole
 * profile (VirindiTank's options and tabs) that works as it stands with what you hold; a page that knows presets first
 * fits it to you (packages/renderer/src/agent/routinePreset.ts): your weapon and shield named so neither is swapped
 * off, your own kits, drinks and ammunition listed.
 *
 * Every number is a VirindiTank option (vtankOptions.ts), and set= changes any of them for one run.
 */
import type { LootRule, RoutineProfile } from './RoutineDoc.js';
import { VT_DEFAULT_MONSTER, emptyVtankData } from './vtankProfile.js';

export const PRESET_NAMES = ['melee-hunt', 'archer-hunt', 'mage-hunt'] as const;
export type PresetName = typeof PRESET_NAMES[number];

/** The preset a word names: its name, or its way of fighting ("mage", "archer", "melee"); null for none. */
export function presetName(word: unknown): PresetName | null {
  const w = String(word ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!w) return null;
  return PRESET_NAMES.find((n) => n === w || n === `${w}-hunt`) ?? null;
}

/** How far from where it was started a preset fights (m): it never wanders off after monster upon monster. */
export const PRESET_HOLD_M = 60;

const MONEY: LootRule[] = [
  { label: 'Coins', action: 'keep', match: { name: '^Pyreals?$' } },
  { label: 'Trade notes', action: 'keep', match: { name: 'Trade Note|\\bNote \\(' } },
];
const HEALING: LootRule[] = [
  { label: 'Healing kits', action: 'keep-up-to', count: 5, match: { name: 'Healing Kit' } },
  { label: 'Drinks', action: 'keep-up-to', count: 30, match: { name: '\\b(?:Health|Stamina|Mana) (?:Draught|Potion|Tonic|Tincture|Elixir|Brew|Philtre)' } },
];
/**
 * Above a rule that sells by value: a scroll such a rule takes is sold, never read. VTank's ReadUnknownScrolls (on by
 * default) looks only at what no rule took or a Leave rule left, so this has it take and read the ones you can learn.
 */
export const SCROLLS_TO_READ: LootRule = { label: 'Scrolls (unknown ones are read)', action: 'ignore', match: { types: ['Writable'] } };
const REST: LootRule[] = [
  SCROLLS_TO_READ,
  { label: 'Worth selling', action: 'sell', match: { valueAtLeast: 250, burdenAtMost: 300 } },
  { label: 'Everything else', action: 'ignore', match: {} },
];

function preset(name: PresetName, description: string, buffs: boolean, settings: Record<string, string | number | boolean>, loot: LootRule[]): RoutineProfile {
  return {
    name, description,
    modules: { buffs, vitals: true, combat: true, looting: true, navigation: true, inventory: true, service: false },
    initialState: 'Hunt',
    states: [{ name: 'Hunt', rules: [{ label: 'Stay near the start', when: [{ kind: 'always' }], do: [{ kind: 'hold-position', meters: PRESET_HOLD_M }] }] }],
    loot: [...MONEY, ...HEALING, ...loot, ...REST],
    buffSets: [], routes: [],
    macro: true, ruleFiring: 'once',
    settings: {
      EnableCombat: true, EnableBuffing: buffs, EnableLooting: true, EnableNav: true, AutoStack: true,
      'CorpseApproachRange-Max': 30, TargetLock: true, SkipUnreachableMonsters: true, SummonPets: false, IdlePeaceMode: true, StopMacroOnDeath: true,
      ...settings,
    },
    vtank: { ...emptyVtankData(), monsters: [{ ...VT_DEFAULT_MONSTER, on: ['A'] }] },
  };
}

const PRESETS: Record<PresetName, () => RoutineProfile> = {
  // Runs in to whatever is within 30 m; heals early (it is the one being hit); stamina is its attack and its defense.
  'melee-hunt': () => preset('melee-hunt',
    'Fights hand to hand near where it is started: runs up to monsters within 30 m, heals with kits and drinks at 60%, keeps stamina up, loots its kills. Your weapon and shield stay in your hands.',
    false,
    {
      AttackDistance: 8, ApproachDistance: 30,
      'Recharge-Norm-HitP': 60, 'Recharge-NoTarg-HitP': 90, 'Recharge-Norm-Stam': 30, 'Recharge-NoTarg-Stam': 60, 'Recharge-Norm-Mana': 1, 'Recharge-NoTarg-Mana': 1,
      MinimumHealKitSuccessChance: 60, GoToPeaceModeToUseKits: false,
    }, []),
  // Shoots from where it stands, and steps up only to what is just out of range.
  'archer-hunt': () => preset('archer-hunt',
    'Shoots from range near where it is started: fires at monsters within 30 m and steps up to those within 40 m, takes the next matching ammunition in your pack when a stack runs out and stops when none is left, heals at 65%, loots its kills.',
    false,
    {
      AttackDistance: 30, ApproachDistance: 40, UseProjectileAwareness: true,
      'Recharge-Norm-HitP': 65, 'Recharge-NoTarg-HitP': 90, 'Recharge-Norm-Stam': 25, 'Recharge-NoTarg-Stam': 50, 'Recharge-Norm-Mana': 1, 'Recharge-NoTarg-Mana': 1,
      MinimumHealKitSuccessChance: 60, GoToPeaceModeToUseKits: false,
    }, [{ label: 'Ammunition', action: 'keep', match: { name: '\\b(?:Arrow|Quarrel|Bolt|Atlatl Dart)s?$' } }]),
  // Buffs first, then bolts; heals earlier than the others and keeps mana for it.
  'mage-hunt': () => preset('mage-hunt',
    'Casts from range near where it is started: keeps your buffs up, bolts monsters within 25 m and steps up to those within 35 m, heals at 70%, restores mana below 40%, loots its kills and picks up components.',
    true,
    {
      AttackDistance: 25, ApproachDistance: 35, UseProjectileAwareness: true, RebuffTimeRemainingSeconds: 120,
      'Recharge-Norm-HitP': 70, 'Recharge-NoTarg-HitP': 90, 'Recharge-Norm-Stam': 25, 'Recharge-NoTarg-Stam': 50, 'Recharge-Norm-Mana': 40, 'Recharge-NoTarg-Mana': 80,
      MinimumHealKitSuccessChance: 80,
    }, [{ label: 'Components', action: 'keep', match: { types: ['SpellComponents'] } }]),
};

/** A fresh copy of a preset. */
export const presetProfile = (name: PresetName): RoutineProfile => PRESETS[name]();
