/**
 * PERF.routine-plan-per-frame (2026-12-08) — the agent host's known-spell rows (AgentHost.spells), built once per
 * spellbook and skill state instead of on every call.
 *
 * Production (first_minute 2026-12-08 01:05Z, a Snapdragon X laptop on battery, a VTank macro running): the routine's
 * 'plan' part averaged 48 ms a frame. Every VirindiTank step (VtMacro.decide, twice a second) asked the host for the
 * spellbook, and the host rebuilt a row for every known spell from the spell table each time: ~10 table reads, a
 * description regex and the spell's range per spell, ~1,500 spells a high-level book. The same rows feed findSpell,
 * pickSpellLevel and the meta's spell checks, each building them again. Nothing in a row changes unless the spellbook,
 * the era's spell table or the school skills that set a spell's range change, so the rows are kept until one does.
 *
 * The rows are frozen and the list is the same array while nothing changed, so a reader that mutates one throws rather
 * than corrupting every later reader, and a reader may key its own cache on the list's identity (AgentApi.spells).
 */
import { SPELL_FLAG_SELF_TARGETED } from '@ac/shared';
import { isProjectileSpellType } from '@ac/dat-parser/file-types/SpellTable.js';
import type { AgentSpell } from './types.ts';
import { spellSkillMod } from './spellFamilies.ts';
import { spellRangeMeters } from '../ui/examine/SpellExamine.ts';

/** The spell table row fields a known-spell row reads (the DAT's SpellBase). */
export interface KnownSpellTableRow {
  name: string;
  desc: string;
  school: number;
  category: number;
  bitfield: number;
  power: number;
  duration?: number;
  nonComponentTargetType: number;
  metaSpellType: number;
  baseRangeMod: number;
  baseRangeConstant: number;
}

/** A spellbook entry (the client's SpellDefinition). */
export interface KnownSpellEntry { id: number; name: string; school: number; level: number }

const SCHOOL_NAMES: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };
/** The game's short school name (War, Life, Item, Creature, Void), as the agent reports it. */
export const agentSchoolName = (school: number): string => SCHOOL_NAMES[school] ?? 'Other';

/** The magic skills a spell's range reads (Creature, Item, Life, War, Void: spellRangeMeters). */
const RANGE_SKILLS = [0x1f, 0x20, 0x21, 0x22, 0x2b] as const;

/** One known spell as the agent reports it (AgentHost.spells), from the spell table row; `skillLevel` sets its range. */
export function knownSpellRow(s: KnownSpellEntry, b: KnownSpellTableRow | undefined, skillLevel: (skillId: number) => number): AgentSpell {
  const row: AgentSpell = { id: s.id, name: s.name, school: agentSchoolName(s.school), level: s.level };
  if (!b) return row;
  if (b.bitfield & SPELL_FLAG_SELF_TARGETED) row.self = true;
  // SpellFlags.Beneficial (0x4) with a duration: an enchantment that helps (ACE SpellFlags.cs).
  if ((b.bitfield & 0x4) && (b.duration ?? 0) !== 0) row.buff = true;
  row.category = b.category;
  row.power = b.power;
  row.duration = b.duration ?? 0;
  row.targetType = b.nonComponentTargetType >>> 0;
  // The skill it raises or lowers, from its description ("Increases the target's Melee Defense skill …").
  const m = spellSkillMod(b.desc ?? '');
  if (m) row.skill = { name: m.skill, raises: m.raises };
  // A missile spell (bolts, streaks, arcs, life and enchantment projectiles): walls stop it.
  if (isProjectileSpellType(b.metaSpellType ?? 0)) row.projectile = true;
  // How far it reaches for you: the spell examine's Range line (DetermineSpellRange), the server's check too.
  // A reach no rank lengthens: no per-skill part (BaseRangeMod 0: every Aura Other, 25 m) or already at the 75 m cap.
  const r = spellRangeMeters(b, skillLevel);
  if (r > 0) {
    row.range = Math.round(r * 10) / 10;
    if (b.baseRangeMod <= 0 || r >= 75) row.rangeFixed = true;
  }
  return row;
}

/**
 * The known-spell rows, kept while the spellbook (its `version`), the spell table and the magic skills' levels are the
 * same. `rows()` returns the same frozen array until one of them changes.
 */
export class KnownSpellRows {
  private key: { version: number; table: unknown; levels: string } | null = null;
  private list: readonly AgentSpell[] = Object.freeze([]);
  /** How many times the rows were built (tests). */
  builds = 0;

  constructor(private readonly src: {
    /** The spellbook and a number that changes whenever it does (MagicController.version). */
    book: () => { version: number; spells: () => Iterable<KnownSpellEntry> };
    /** The era's spell table rows by id, or null before it loads. */
    table: () => { spells: { get(id: number): KnownSpellTableRow | undefined } } | null;
    /** A skill's level as the spell examine reads it (InqSkillLevel: ranks + init level). */
    skillLevel: (skillId: number) => number;
  }) {}

  rows(): AgentSpell[] {
    const book = this.src.book();
    const table = this.src.table();
    let levels = '';
    for (const id of RANGE_SKILLS) levels += `${this.src.skillLevel(id)},`;
    const k = this.key;
    if (k && k.version === book.version && k.table === table && k.levels === levels) return this.list as AgentSpell[];
    const lv = new Map<number, number>(RANGE_SKILLS.map((id) => [id, this.src.skillLevel(id)]));
    const level = (id: number): number => lv.get(id) ?? this.src.skillLevel(id);
    const out: AgentSpell[] = [];
    for (const s of book.spells()) out.push(Object.freeze(knownSpellRow(s, table?.spells.get(s.id), level)));
    this.list = Object.freeze(out);
    this.key = { version: book.version, table, levels };
    this.builds++;
    return this.list as AgentSpell[];
  }
}

