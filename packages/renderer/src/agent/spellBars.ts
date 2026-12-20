/**
 * AGENT.spell-bars — the character's spell bars for an agent (ac_spell_bar): the tabs as text, which known spells are
 * on none, and the nearest known names to one that isn't known. Pure; the bar itself is the game UI's
 * (GameUI.agentSpellBars / agentSpellBarAdd / agentSpellBarRemove, the spellbook drag's own path), so the visible
 * bar, the client's list and the server's stored favourites stay one thing.
 *
 * Every era's server stores the bars: ACE and ClassicACE in CharacterPropertiesSpellBar (HandleActionAddSpellFavorite
 * / RemoveSpellFavorite), the GDL family in PlayerModule::favorite_spells_[8], the AC1999 server in
 * favorite_spells_[0] alone (its client has one bar and no tabs: eraClientRules().spellBarTabs).
 */
import type { AgentSpell } from './types.ts';

/** The bars as the game UI holds them: each tab's spell ids in order (as many tabs as the era has), and the open tab (0-based). */
export interface SpellBarsState { tabs: number[][]; open: number }

/** Words that say nothing about which spell a name means. */
const GENERIC = new Set(['self', 'other', 'of', 'the', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii']);

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The known spells nearest a name that matched none: by shared words first, then by spelling. Up to `max` names. */
export function closestSpellNames(known: readonly AgentSpell[], query: string, max = 3): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/).filter((w) => !GENERIC.has(w));
  const near = Math.max(2, Math.floor(q.length / 3));
  return known.map((k) => {
    const n = k.name.toLowerCase();
    const nw = n.split(/\s+/);
    return { name: k.name, shared: words.filter((w) => nw.includes(w)).length, d: editDistance(q, n) };
  }).filter((x) => x.shared > 0 || x.d <= near)
    .sort((a, b) => b.shared - a.shared || a.d - b.d || a.name.localeCompare(b.name))
    .slice(0, max).map((x) => x.name);
}

/** "tab 3" (1-based), or "the spell bar" where the era has one bar and no tabs. */
export function tabLabel(tab: number, tabs: number): string { return tabs <= 1 ? 'the spell bar' : `tab ${tab + 1}`; }

/** The 1-based tabs a spell is on (empty: on none). */
export function tabsHolding(bars: SpellBarsState, spellId: number): number[] {
  const out: number[] = [];
  bars.tabs.forEach((t, i) => { if (t.includes(spellId)) out.push(i + 1); });
  return out;
}

/** One tab's line: "tab 2 (open): 1 Flame Bolt I, 2 Heal Self I" / "tab 3: empty". */
export function tabLine(bars: SpellBarsState, tab: number, nameOf: (id: number) => string): string {
  const ids = bars.tabs[tab] ?? [];
  const head = bars.tabs.length <= 1 ? 'spell bar' : `tab ${tab + 1}${tab === bars.open ? ' (open)' : ''}`;
  return `${head}: ${ids.length ? ids.map((id, i) => `${i + 1} ${nameOf(id)}`).join(', ') : 'empty'}`;
}

/** Every tab in order with its slots, then how many known spells are on none. */
export function spellBarsText(bars: SpellBarsState, known: readonly AgentSpell[]): string {
  const byId = new Map(known.map((s) => [s.id, s.name]));
  const nameOf = (id: number): string => byId.get(id) ?? `spell ${id}`;
  const on = new Set(bars.tabs.flat());
  const off = known.filter((s) => !on.has(s.id)).length;
  const lines = bars.tabs.map((_, t) => tabLine(bars, t, nameOf));
  if (bars.tabs.length <= 1) lines.push('This era has one spell bar and no tabs.');
  lines.push(known.length ? `${off} of your ${known.length} known spells ${off === 1 ? 'is' : 'are'} on no bar${off ? ' (ac_spells off_bar=true lists them)' : ''}.` : 'You know no spells.');
  return lines.join('\n');
}
