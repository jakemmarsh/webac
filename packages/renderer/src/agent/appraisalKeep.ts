/**
 * AGENT.appraisals-survive-reload (2026-12-20) — the appraisals of what you carry and wear, kept across a reload of
 * the tab.
 *
 * The page's appraisal store (main.ts agentAppraisals) is memory: a reload emptied it, and every armor level an hour of
 * play had appraised read "not appraised" again (hosted connector, AC1999 prod 2026-12-20: ac_inventory after a reload).
 * The tab's sessionStorage outlives a reload and ends with the tab, which is the life these have: a guid names the same
 * item for as long as it is carried, and what is stored is only what an appraisal of it said. Bounded: carried items
 * only (never a creature's assessment or a world object's), the newest {@link APPRAISALS_PERSISTED}, one key per
 * character. Restored entries never replace one this page already holds, and only for what is carried now.
 */
import type { AgentAppraisal } from './itemRecord.js';
import { rememberOwn } from './ownFigures.js';

/** How many carried items' appraisals are written (newest first to be kept). */
export const APPRAISALS_PERSISTED = 200;

/** The JSON text for the newest `cap` appraisals of carried items (`carried`), without their arrival times (page clocks). */
export function packAppraisals(store: ReadonlyMap<number, AgentAppraisal>, carried: (guid: number) => boolean, cap = APPRAISALS_PERSISTED): string {
  const rows: Array<[number, AgentAppraisal]> = [];
  for (const [g, a] of store) {
    if (a.creature || !carried(g)) continue;
    const { at: _at, ...rest } = a;
    rows.push([g >>> 0, rest]);
  }
  return JSON.stringify({ v: 1, rows: rows.slice(-cap) });
}

const isRec = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * Put stored appraisals back: only for items carried now, never over one already in the store. Returns how many went
 * in. Text that is not ours (another version, damaged) restores nothing.
 */
export function restoreAppraisals(store: Map<number, AgentAppraisal>, text: string | null | undefined, carried: (guid: number) => boolean): number {
  if (!text) return 0;
  let j: unknown;
  try { j = JSON.parse(text); } catch { return 0; }
  if (!isRec(j) || j.v !== 1 || !Array.isArray(j.rows)) return 0;
  let n = 0;
  for (const row of j.rows.slice(-APPRAISALS_PERSISTED)) {
    if (!Array.isArray(row) || typeof row[0] !== 'number' || !isRec(row[1])) continue;
    const g = row[0] >>> 0, a = row[1];
    if (store.has(g) || !carried(g) || !isRec(a.int) || !isRec(a.float) || !isRec(a.string) || !isRec(a.bool) || !isRec(a.did)) continue;
    store.set(g, {
      int: a.int as Record<number, number>, float: a.float as Record<number, number>, string: a.string as Record<number, string>,
      bool: a.bool as Record<number, boolean>, did: a.did as Record<number, number>,
      spells: Array.isArray(a.spells) ? a.spells.filter((s): s is string => typeof s === 'string') : [],
      spellIds: Array.isArray(a.spellIds) ? a.spellIds.filter((s): s is number => typeof s === 'number') : [],
      activeSpellIds: Array.isArray(a.activeSpellIds) ? a.activeSpellIds.filter((s): s is number => typeof s === 'number') : [],
      ...(isRec(a.enchanted) ? { enchanted: a.enchanted as AgentAppraisal['enchanted'] } : {}),
      ...(Array.isArray(a.auras) ? { auras: a.auras.filter(isRec) as AgentAppraisal['auras'] } : {}),
      ...(isRec(a.own) ? { own: a.own as Record<number, number> } : {}),
      ...(typeof a.maxVelocity === 'number' ? { maxVelocity: a.maxVelocity } : {}),
      ...(typeof a.stack === 'number' ? { stack: a.stack } : {}),
      ...(a.failed === true ? { failed: true } : {}),
      // From before this page: of unknown age, so what goes stale (a worn item's mana) is read again.
      at: -Infinity,
    });
    n++;
  }
  return n;
}

/**
 * What the store keeps when an appraisal arrives: the new one, except a FAILED appraisal of an item (the AC1999
 * server's failed skill roll sends the item with its numbers stripped: ObjectMsgs.cpp IdentifyObjectFail) over an
 * earlier one that succeeded, which says more and is still true. A creature's assessment always replaces (its health
 * is in a failed one too). What an earlier one showed of an item with no spell on it goes along (rememberOwn): a server
 * that never says which spells are in the numbers leaves nothing else to know its own figures by.
 */
export function appraisalToKeep(prev: AgentAppraisal | undefined, next: AgentAppraisal): AgentAppraisal {
  if (next.failed && prev && !prev.failed && !next.creature && !prev.creature) return prev;
  if (next.creature || next.failed) return next;
  const own = rememberOwn(prev?.creature ? undefined : prev, next);
  return own ? { ...next, own } : next;
}
