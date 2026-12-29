/**
 * AGENT.supplies (2026-12-24): what this character's way of fighting uses up, how much is left and how long it lasts.
 * One mechanism for every kind of fighter: spell components for a caster, the ammunition its launcher fires (or its
 * thrown weapon) for an archer, healing kits, and the drinks that give back health, stamina or mana for anyone.
 *
 * Which of them count is read from the character, never from a class guess: the weapon in hand, the trained skills and
 * what was used this session. A swordsman with Item Enchantment trained hears of components once it casts; a mage hears
 * of healing kits only when it carries or uses them.
 *
 * No item names are kept here: components are what the spell's own formula names (AgentHost.spellComponents, the era's
 * spell table), ammunition is matched by AmmoType (ammo.ts), a kit by its Healer flag, a drink by the vital its
 * examination says it restores (BoosterEnum 89), else by its name.
 */
import type { AgentItem } from './types.ts';
import { ammoInUse, spareAmmo, wieldedMissile } from './ammo.ts';
import { supplyOf, type SupplyVital } from './macro/routineSupplies.ts';
import { wieldedWeapon } from './macro/wieldedWeapon.ts';

export type SupplyKind = 'components' | 'ammunition' | 'healing kits' | 'health drinks' | 'stamina drinks' | 'mana drinks';
export type SupplyLevel = 'ok' | 'low' | 'out';
export interface SupplyLine {
  kind: SupplyKind;
  level: SupplyLevel;
  /** "ammunition 148 Arrow (8 on your Shortbow), about 24 min at 6/min". */
  text: string;
}

/** A spell the character casts (or, before its first cast, the strongest it can). */
export interface SupplySpell { id: number; name: string; components: string[] }

export interface SupplyInput {
  now: number;
  items: readonly AgentItem[];
  /** Whether a skill of this name is trained (the era's own skill list). */
  trained: (skill: string) => boolean;
  /** The strongest spells it can cast, asked only for a caster that has cast nothing yet. */
  strongest: () => SupplySpell[];
  /** An examined item's BoosterEnum (89): the vital a drink restores; undefined when it was not examined. */
  booster: (guid: number) => number | undefined;
  /** Whether the server charges components, when it said so (AgentHost.spellComponentsRequired); unset: not known, as on ACE. */
  componentsRequired?: boolean;
  /** The buffs one pass of the running routine casts (VtMacro.buffPass), one entry per cast: fewer components than that is low. */
  buffPass?: readonly SupplySpell[];
  /** A macro is casting: a component run out waits OUT_HOLD_MS to be said, as the macro's next cast says it with the spell it takes instead. */
  macroCasts?: boolean;
}

const HEALER = 0x00010000;
const IT_FOOD = 0x20;
/** Use counts toward the rate for this long. */
const RATE_WINDOW_MS = 10 * 60_000;
/** How long a component run out waits for the macro's own word on it (SupplyInput.macroCasts). */
export const OUT_HOLD_MS = 6000;
/** A spell cast (or a supply used) this long ago still counts as one the character uses. */
const USED_MS = 30 * 60_000;
/** A fall of more than this in one look is a sale, a gift or a move to another pack's owner, not use. */
const MAX_USE_PER_LOOK = 15;
/** With a known rate, this little time left is low (minutes). */
export const SUPPLY_LOW_MIN = 10;
/** Without a rate, a count under `low` is low; at or under `critical` it is low whatever the rate. */
const MARKS: Record<SupplyKind, { low: number; critical: number }> = {
  // Counted in casts: VTank's own SpellCompMin-Normal (20) and -Critical (4).
  components: { low: 20, critical: 4 },
  ammunition: { low: 50, critical: 10 },
  // Counted in charges (a kit's Structure) where the client knows them.
  'healing kits': { low: 10, critical: 3 },
  'health drinks': { low: 5, critical: 2 },
  'stamina drinks': { low: 5, critical: 2 },
  'mana drinks': { low: 5, critical: 2 },
};
const RANK: Record<SupplyLevel, number> = { ok: 0, low: 1, out: 2 };
const DRINK: Record<SupplyVital, SupplyKind> = { health: 'health drinks', stamina: 'stamina drinks', mana: 'mana drinks' };
const BOOSTER: Record<number, SupplyVital> = { 2: 'health', 4: 'stamina', 6: 'mana' };

/** A component's name as the pack may write it: "Prismatic Tapers" is the formula's "Prismatic Taper". */
export const componentKey = (n: string): string => n.trim().toLowerCase().replace(/s$/, '');

/** Carried counts by component key (worn items aside, every pack counted), as the server counts them. */
export function componentCounts(items: readonly { name: string; stack?: number; where?: string }[]): Map<string, number> {
  const have = new Map<string, number>();
  for (const i of items) {
    if (i.where === 'equipped') continue;
    const k = componentKey(i.name);
    have.set(k, (have.get(k) ?? 0) + Math.max(1, i.stack ?? 1));
  }
  return have;
}

/** How many of each component one cast needs. */
function needOf(components: readonly string[]): Map<string, { name: string; n: number }> {
  const need = new Map<string, { name: string; n: number }>();
  for (const c of components) { const k = componentKey(c); const e = need.get(k); if (e) e.n++; else need.set(k, { name: c, n: 1 }); }
  return need;
}

/** A component the pack holds too few of for one cast. */
export interface Shortage { name: string; need: number; have: number }

/** The components of a spell the pack is short of. */
export function shortages(components: readonly string[], items: readonly { name: string; stack?: number; where?: string }[]): Shortage[] {
  return shortagesOf(components, componentCounts(items));
}

/** The same over a pack already counted (componentCounts): a whole book is weighed against one count. */
export function shortagesOf(components: readonly string[], have: ReadonlyMap<string, number>): Shortage[] {
  return [...needOf(components)].flatMap(([k, e]) => ((have.get(k) ?? 0) < e.n ? [{ name: e.name, need: e.n, have: have.get(k) ?? 0 }] : []));
}

/** The same, by name. */
export function missingComponents(components: readonly string[], items: readonly { name: string; stack?: number; where?: string }[]): string[] {
  return shortages(components, items).map((s) => s.name);
}

/** "out of Prismatic Taper (1 left, Flame Bolt V needs 4)". */
export function outOfText(spell: string, short: readonly Shortage[]): string {
  return `out of ${short.map((s) => `${s.name} (${s.have ? `${num(s.have)} left` : 'none left'}, ${spell} needs ${s.need})`).join(' and ')}`;
}

interface Track { count: number; uses: Array<{ at: number; n: number }>; announced: SupplyLevel; announcedAt: number; /** Run out, and not said yet (OUT_HOLD_MS). */ outAt?: number }
interface Reading { /** The first component of a formula: its scarab, which sets the spell's level. */ lead?: boolean; key: string; kind: SupplyKind; label: string; count: number; level: SupplyLevel; perMin: number | null; leftMin: number | null; /** Whether running short matters to this character. */ relied: boolean; note?: string; /** What one pass of the routine's buffs takes, when that is why it is low. */ pass?: number; /** Components: the casts it is sure to pay for. */ casts?: number }

const num = (n: number): string => n.toLocaleString('en-US');

export class SupplyWatch {
  private tracks = new Map<string, Track>();
  private casts = new Map<number, SupplySpell & { at: number }>();
  /** A cast landed with a component missing: this server charges none. */
  private free = false;
  /** A cast was refused for want of components: this server charges them, whatever a later answer seemed to say. */
  private refused = false;
  /** Every component listed so far, by key: it stays on the line while you carry it. */
  private known = new Map<string, { name: string; lead: boolean }>();
  private lines: SupplyLine[] = [];
  private firstLook = true;

  /** A cast that went out. `paid`: the pack held what it needs. */
  noteCast(spell: SupplySpell, now: number, paid: boolean): void {
    if (!spell.components.length) return;
    if (!paid && !this.refused) this.free = true;
    this.casts.set(spell.id, { ...spell, at: now });
    if (this.casts.size > 60) this.casts.delete(this.casts.keys().next().value!);
  }

  /** The server (or the client's own check) refused a cast for want of components: it does charge them. */
  noteRefused(spell: SupplySpell, now: number): void {
    this.free = false;
    this.refused = true;
    if (spell.components.length) this.casts.set(spell.id, { ...spell, at: now });
  }

  /** Whether this server charges components: by its own word, else by what it did with a cast; undefined: not known. */
  charges(said: boolean | undefined): boolean | undefined { return said ?? (this.refused ? true : this.free ? false : undefined); }

  /** Told already (a refused cast's own event): the next look doesn't say the same again. */
  markTold(components: readonly string[], items: readonly { name: string; stack?: number; where?: string }[]): void {
    const have = componentCounts(items);
    for (const c of components) {
      const k = componentKey(c), n = have.get(k) ?? 0;
      const t = this.tracks.get(`c:${k}`) ?? { count: n, uses: [], announced: 'ok', announcedAt: n };
      this.tracks.set(`c:${k}`, { ...t, announced: 'out', announcedAt: n });
    }
  }

  /** What is left as of the last look. */
  read(): SupplyLine[] { return this.lines; }

  /** A new character: nothing of the last one's counts. */
  reset(): void { this.tracks.clear(); this.casts.clear(); this.known.clear(); this.free = false; this.refused = false; this.lines = []; this.firstLook = true; }

  /**
   * One look at the pack. `crossed`: what fell to low, or ran out, since it was last said; once per fall, said again only
   * after a refill. The first look is the state things started in and crosses nothing.
   */
  look(input: SupplyInput): { lines: SupplyLine[]; crossed: string[] } {
    const readings = this.readings(input);
    const crossed: string[] = [];
    for (const r of readings) {
      const t = this.tracks.get(r.key)!;
      if (r.count > t.announcedAt * 1.3 + 2) { t.announced = 'ok'; t.announcedAt = r.count; }
      if (r.level !== 'out') delete t.outAt;
      if (RANK[r.level] <= RANK[t.announced]) { t.announcedAt = Math.min(t.announcedAt, r.count); continue; }
      if (r.kind === 'components' && r.level === 'out' && input.macroCasts && !this.firstLook && input.now - (t.outAt ??= input.now) < OUT_HOLD_MS) continue;
      if (!this.firstLook) crossed.push(this.crossedText(r));
      t.announced = r.level;
      t.announcedAt = r.count;
    }
    this.firstLook = false;
    this.lines = this.format(readings);
    return { lines: this.lines, crossed };
  }

  private crossedText(r: Reading): string {
    const what = r.kind === 'components' ? `component ${r.label}` : r.kind === 'ammunition' ? `ammunition ${r.label}` : r.kind;
    if (r.level === 'out') return `OUT OF ${what}${r.note ? ` (${r.note})` : ''}`;
    return `${what} LOW: ${num(r.count)} left${this.castsText(r)}${this.timeText(r)}${this.passText(r)}`;
  }

  /**
   * At least, not about: each component of a formula burns by chance, once at most a cast (ACE Spell.TryBurnComponents:
   * the spell's loss × the component's CDM × difficulty / skill; GDLE and the AC1999 server roll each one too).
   * Only when few: with more, the time left says it.
   */
  private castsText(r: Reading): string { return r.casts && r.casts < MARKS.components.low ? `, at least ${num(r.casts)} cast${r.casts === 1 ? '' : 's'}` : ''; }

  private passText(r: Reading): string { return r.pass ? `, and one pass of your routine's buffs takes ${num(r.pass)}` : ''; }

  private timeText(r: Pick<Reading, 'perMin' | 'leftMin'>): string {
    if (r.perMin === null || r.leftMin === null) return '';
    const rate = r.perMin >= 10 ? Math.round(r.perMin) : Math.round(r.perMin * 10) / 10;
    return `, about ${r.leftMin < 1 ? 'a minute' : `${num(Math.round(r.leftMin))} min`} at ${rate}/min`;
  }

  private used(key: string, now: number): boolean {
    const u = this.tracks.get(key)?.uses;
    return !!u?.length && now - u[u.length - 1].at < USED_MS;
  }

  private reading(input: SupplyInput, key: string, kind: SupplyKind, label: string, count: number, relied: boolean, per = 1, pass = 0): Reading {
    const now = input.now;
    let t = this.tracks.get(key);
    if (!t) { t = { count, uses: [], announced: 'ok', announcedAt: count }; this.tracks.set(key, t); }
    const fell = t.count - count;
    if (fell > 0 && fell <= Math.max(MAX_USE_PER_LOOK, per)) t.uses.push({ at: now, n: fell });
    t.count = count;
    while (t.uses.length && now - t.uses[0].at > USED_MS) t.uses.shift();
    const recent = t.uses.filter((u) => now - u.at <= RATE_WINDOW_MS);
    const total = recent.reduce((s, u) => s + u.n, 0);
    const span = recent.length ? recent[recent.length - 1].at - recent[0].at : 0;
    // A rate needs a few uses over most of a minute; one drink says nothing about the next.
    const perMin = total >= 3 && span >= 45_000 ? total / Math.max(1, span / 60_000) : null;
    const leftMin = perMin ? count / perMin : null;
    const m = MARKS[kind];
    const units = count / per;
    const level: SupplyLevel = count < per ? 'out' : units <= m.critical || (leftMin !== null ? leftMin < SUPPLY_LOW_MIN : units < m.low) || count < pass ? 'low' : 'ok';
    const counts = relied || t.uses.length > 0;
    return { key, kind, label, count, level: counts ? level : 'ok', perMin, leftMin, relied: counts, ...(count < pass ? { pass } : {}), ...(kind === 'components' ? { casts: Math.floor(units) } : {}) };
  }

  private readings(input: SupplyInput): Reading[] {
    const { items, now, trained } = input;
    const out: Reading[] = [];
    const weapon = wieldedWeapon([...items]);
    for (const [id, s] of this.casts) if (now - s.at > USED_MS) this.casts.delete(id);
    const war = trained('War Magic') || trained('Void Magic');
    const casts = this.casts.size > 0 || weapon?.kind === 'caster' || (war && weapon === null);
    const life = casts && trained('Life Magic');

    // Components: of the spells it casts; before the first cast, of the strongest it can.
    if (casts && this.charges(input.componentsRequired) !== false) {
      const guess = this.casts.size === 0;
      // The routine's buffs with them: cast once in half an hour or more, their own components left the line (and its
      // warnings) just before the next round needed them (a Copper Scarab, 2026-12-27).
      const spells = [...(guess ? input.strongest() : this.casts.values()), ...(input.buffPass ?? [])];
      const have = componentCounts(items);
      const need = new Map<string, { name: string; n: number; spell: string }>();
      for (const s of spells) for (const [k, e] of needOf(s.components)) { const w = need.get(k); if (!w || w.n < e.n) need.set(k, { name: e.name, n: e.n, spell: s.name }); }
      const leads = new Set(spells.flatMap((s) => (s.components.length ? [componentKey(s.components[0])] : [])));
      const pass = needOf((input.buffPass ?? []).flatMap((s) => s.components));
      // Nothing cast and none carried: the server may charge none. Said only when the client knows it does.
      if (!guess || input.componentsRequired === true || [...need.keys()].some((k) => (have.get(k) ?? 0) > 0)) {
        for (const [k, e] of need) {
          const r = this.reading(input, `c:${k}`, 'components', e.name, have.get(k) ?? 0, true, e.n, pass.get(k)?.n ?? 0);
          r.note = `${e.spell} needs ${e.n > 1 ? `${e.n} of it` : 'it'}`;
          const lead = leads.has(k) || !!this.known.get(k)?.lead;
          this.known.set(k, { name: e.name, lead });
          out.push({ ...r, lead });
        }
        // Listed before and still carried, though no spell cast lately takes it (the first cast replaces the guess, and a
        // cast is forgotten after USED_MS): 26 Pyreal Scarabs left the line while in the pack. Never low: not in use.
        for (const [k, c] of this.known) {
          const n = need.has(k) ? 0 : have.get(k) ?? 0;
          if (n > 0) out.push({ ...this.reading(input, `c:${k}`, 'components', c.name, n, false), level: 'ok', lead: c.lead });
        }
      }
    }

    // Ammunition: everything carried the launcher in hand fires, the slot and the pack together.
    const rows = [...items];
    const { launcher, ammo } = wieldedMissile(rows);
    if (launcher) {
      const use = ammoInUse(rows);
      const spare = spareAmmo(rows, use);
      const loaded = use?.thrown ? launcher.stack ?? 1 : ammo?.stack ?? (ammo ? 1 : 0);
      const count = loaded + spare.reduce((s, i) => s + (i.stack ?? 1), 0);
      const names = new Set([...(use ? [use.name] : []), ...spare.map((i) => i.name)]);
      const label = names.size === 1 ? [...names][0] : names.size ? `${[...names][0]} and ${names.size - 1} other kind${names.size > 2 ? 's' : ''}` : `for your ${launcher.name}`;
      const r = this.reading(input, 'ammo', 'ammunition', label, count, true);
      if (count > loaded) r.note = `${num(loaded)} ${use?.thrown ? 'in hand' : `on your ${launcher.name}`}, the rest in your pack`;
      out.push(r);
    }

    // Kits and drinks.
    const kits = items.filter((i) => ((i.objectDescFlags ?? 0) & HEALER) !== 0);
    const charges = kits.reduce((s, i) => s + (i.structure ?? 1) * (i.structure === undefined ? i.stack ?? 1 : 1), 0);
    const heals = trained('Healing');
    const drinks: Record<SupplyVital, number> = { health: 0, stamina: 0, mana: 0 };
    for (const i of items) {
      if (i.where === 'equipped' || kits.includes(i) || ((i.itemType ?? IT_FOOD) & IT_FOOD) === 0) continue;
      const b = input.booster(i.guid);
      const by = b === undefined ? supplyOf(i.name) : null;
      const vital = b !== undefined ? BOOSTER[b] : by?.kind === 'drinks' ? by.vital : undefined;
      if (vital) drinks[vital] += i.stack ?? 1;
    }
    const wantsKits = heals && !life;
    if (kits.length || wantsKits || this.used('kits', now)) out.push(this.reading(input, 'kits', 'healing kits', kits.some((i) => i.structure !== undefined) ? 'charges' : 'kits', charges, wantsKits));
    for (const vital of ['health', 'stamina', 'mana'] as const) {
      const key = `d:${vital}`;
      // The only healing it has: no kits, no Life Magic in use.
      const only = vital === 'health' && !kits.length && !life && !wantsKits;
      // Drinks carried for what the fight spends: stamina for weapon or bow, mana for spells.
      const leaned = vital === 'stamina' ? !!weapon && weapon.kind !== 'caster' : vital === 'mana' && casts;
      if (drinks[vital] || only || this.used(key, now)) out.push(this.reading(input, key, DRINK[vital], '', drinks[vital], (only || leaned) && drinks[vital] > 0));
    }
    return out;
  }

  private format(rs: Reading[]): SupplyLine[] {
    const lines: SupplyLine[] = [];
    const comps = rs.filter((r) => r.kind === 'components').sort((a, b) => RANK[b.level] - RANK[a.level] || a.count - b.count);
    if (comps.length) {
      const one = (r: Reading): string => `${r.label} ${num(r.count)}${r.level === 'out' ? ` OUT${r.note ? ` (${r.note})` : ''}` : r.level === 'low' ? ` LOW${this.castsText(r)}${this.timeText(r)}${this.passText(r)}` : ''}`;
      // The shortest first: every one low or out, every scarab (cut by count, they came and went from the line as the
      // others were used), and the rest up to five in all.
      const must = (r: Reading): boolean => r.level !== 'ok' || !!r.lead;
      let room = 5 - comps.filter(must).length;
      const shown = comps.filter((r) => must(r) || room-- > 0);
      const soonest = comps.filter((r) => r.leftMin !== null && r.level === 'ok').sort((a, b) => a.leftMin! - b.leftMin!)[0];
      const level = comps.reduce<SupplyLevel>((l, r) => (RANK[r.level] > RANK[l] ? r.level : l), 'ok');
      lines.push({ kind: 'components', level, text: `components ${shown.map(one).join(', ')}${comps.length > shown.length ? ` +${comps.length - shown.length} more kinds` : ''}${level === 'ok' && soonest ? ` (${soonest.label} lasts${this.timeText(soonest).replace(/^,/, '')})` : ''}` });
    }
    for (const r of rs) {
      if (r.kind === 'components') continue;
      const mark = r.level === 'low' ? ' LOW' : '';
      if (r.count <= 0) { lines.push({ kind: r.kind, level: r.level, text: `${r.kind} NONE${r.kind === 'ammunition' ? ` ${r.label}` : ''}` }); continue; }
      const what = r.kind === 'ammunition' ? `ammunition ${num(r.count)} ${r.label}${r.note ? ` (${r.note})` : ''}`
        : r.kind === 'healing kits' ? `healing kits ${num(r.count)}${r.label === 'charges' ? ' charges' : ''}` : `${r.kind} ${num(r.count)}`;
      lines.push({ kind: r.kind, level: r.level, text: `${what}${mark}${this.timeText(r)}` });
    }
    return lines;
  }
}
