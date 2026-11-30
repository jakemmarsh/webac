/**
 * The select screen's view-model: the CharacterList slots joined to the summaries by guid, ordered, and formatted
 * with select/summaries.ts's formatters. Pure (no DOM, no storage); the view only draws what this returns.
 */
import type { CharacterSlot } from '../state.js';
import {
  formatDetailLine, formatLastPlayed, formatOfflineBonus, sortSummaries,
  type CharacterSummaries, type CharacterSummary,
} from '../../select/summaries.js';

export interface CardVm {
  guid: number;
  name: string;
  /** Pending deletion: greyed, cannot be played or selected. */
  deleted: boolean;
  /** Null = no summary for this slot (names-only card). */
  level: number | null;
  /** "Aluvian Swordsman · Holtburg" (no level: the card shows that on its own); '' when there is no summary. */
  detail: string;
  /** "Level 126 · Aluvian Swordsman · Holtburg" for the stage header; '' without a summary. */
  headline: string;
  /** "today", "3 days ago", "New"; null without a summary. */
  lastPlayed: string | null;
  /** The summary says the character was never played (no last-played time): the view shows "New character" instead of a date. */
  neverPlayed: boolean;
  /** "+100% XP and Luminance for 1h 16m"; null when the server's bonus is off or there is no summary. */
  bonus: string | null;
  summary: CharacterSummary | null;
}

const cmpName = (a: string, b: string): number => {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Drop "Level N" and its separator from a formatDetailLine result: the card shows the level on its own. */
export function stripLevel(line: string): string {
  return line.replace(/^Level \d+(?: · )?/, '');
}

/**
 * The cards, in order: characters with a summary first (level highest first, then most recently played, then name:
 * `sortSummaries`), then the ones without (by name; every card when the summaries are null), then the ones pending
 * deletion (by name). A summary whose guid is not in `slots` is ignored: the CharacterList is the authority.
 */
export function buildCards(slots: readonly CharacterSlot[], summaries: CharacterSummaries | null | undefined, now: Date = new Date()): CardVm[] {
  const byGuid = new Map<number, CharacterSummary>();
  for (const s of summaries?.characters ?? []) byGuid.set(s.guid, s);
  const mk = (slot: CharacterSlot, summary: CharacterSummary | null): CardVm => {
    const headline = summary ? formatDetailLine(summary) : '';
    return {
      guid: slot.guid, name: slot.name, deleted: slot.deleted,
      level: summary ? summary.level : null,
      detail: stripLevel(headline), headline,
      lastPlayed: summary ? formatLastPlayed(summary.last_played_unix, now) : null,
      neverPlayed: !!summary && summary.last_played_unix === null,
      bonus: summary ? formatOfflineBonus(summary.offline_bonus) : null,
      summary,
    };
  };
  const live = slots.filter((s) => !s.deleted);
  const withSummary = live.filter((s) => byGuid.has(s.guid));
  const slotOf = new Map(withSummary.map((s) => [s.guid, s] as const));
  const ordered = sortSummaries(withSummary.map((s) => byGuid.get(s.guid)!)).map((sum) => mk(slotOf.get(sum.guid)!, sum));
  const bare = live.filter((s) => !byGuid.has(s.guid)).sort((a, b) => cmpName(a.name, b.name)).map((s) => mk(s, null));
  const gone = slots.filter((s) => s.deleted).sort((a, b) => cmpName(a.name, b.name)).map((s) => mk(s, null));
  return [...ordered, ...bare, ...gone];
}

/** The guid to preselect: the remembered one when it is still a playable card, else the first playable card, else null. */
export function pickSelection(cards: readonly CardVm[], remembered: number | null): number | null {
  const playable = cards.filter((c) => !c.deleted);
  if (remembered !== null && playable.some((c) => c.guid === remembered)) return remembered;
  return playable[0]?.guid ?? null;
}

/** Every slot is taken (pending-deletion characters still hold their slot, as ACE and the headless create count them). */
export function slotsFull(slotCount: number, characterCount: number): boolean {
  return slotCount > 0 && characterCount >= slotCount;
}
