/**
 * FEATURE.retail-character-prefill — a retail character's record from
 * TreeStats (https://treestats.net/api: `/<Server>/<Name>.json`), asked for by
 * the player's own browser when they press Look Up; nothing cached or stored.
 * The player gives only the name: all nine retail servers are asked for it.
 * That address matches a name exactly, capitals included, so when none has it
 * the site's search (which ignores case, but returns only its first results)
 * gives the spelling and servers of an exact match, and those are asked.
 *
 * The record names the uploader's account (`account_name`). parseTreeStatsRecord
 * copies only the fields named in RetailCharacter, so it never leaves this file.
 *
 * TreeStats kept running after retail: an upload made after the servers closed
 * (2017-01-31) can only come from an emulator that reused a retail server's name.
 */
import type { AttributeKey } from '../ui/ChargenAttributeSliders.js';
import type { RetailCharacter, RetailSkill } from './RetailCharacter.js';

export const TREESTATS_ORIGIN = 'https://treestats.net';

/** The nine retail servers, as TreeStats spells them, and as players did. */
export const RETAIL_SERVERS: readonly { id: string; label: string }[] = Object.freeze([
  { id: 'Darktide', label: 'Darktide' },
  { id: 'Frostfell', label: 'Frostfell' },
  { id: 'Harvestgain', label: 'Harvestgain' },
  { id: 'Leafcull', label: 'Leafcull' },
  { id: 'Morningthaw', label: 'Morningthaw' },
  { id: 'Solclaim', label: 'Solclaim' },
  { id: 'Thistledown', label: 'Thistledown' },
  { id: 'Verdantine', label: 'Verdantine' },
  { id: 'WintersEbb', label: "Winter's Ebb" },
]);

/** The day after the servers closed was over everywhere: anything later is not retail. */
export const RETAIL_CLOSED_MS = Date.UTC(2017, 1, 2);

/** A lookup gives up after this long in all, quiet retries included. */
export const LOOKUP_TIMEOUT_MS = 15_000;
/** The wait before the one quiet retry of a request that failed or met a server error. */
export const LOOKUP_RETRY_DELAY_MS = 1_500;

export type RetailLookupResult =
  /** One per server that has the name, in RETAIL_SERVERS order. */
  | { status: 'found'; characters: RetailCharacter[] }
  | { status: 'not_found' }
  /** First uploaded (or born) after retail closed: an emulator's character. */
  | { status: 'not_retail' }
  | { status: 'unavailable' };

const ATTRIBUTES: readonly AttributeKey[] = ['strength', 'endurance', 'coordination', 'quickness', 'focus', 'self'];
/** PropertyInt AugmentationInnateStrength … Self (reference/ACE PropertyInt.cs 218-223). */
const INNATE_AUGMENTATION_PROPERTY: Readonly<Record<AttributeKey, number>> = {
  strength: 218, endurance: 219, coordination: 220, quickness: 221, focus: 222, self: 223,
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : null);
const str = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 64) : '');
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** "2015-03-04 19:10:12 +0000" and "2001-01-28T03:53:22+00:00" (Date.parse refuses the first in some browsers). */
export function parseRecordTime(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.\d+)?\s*(?:Z|UTC|([+-])(\d\d):?(\d\d))?$/.exec(v.trim());
  if (!m) return null;
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) : 0;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) - offset * 60_000;
  return Number.isFinite(t) ? t : null;
}

export type ParsedRecord = { status: 'found'; character: RetailCharacter } | { status: 'not_retail' };

/**
 * The record's usable fields; null when it isn't a character record. About 41% of
 * the records are bare (docs/retail-character-prefill.md): a character only seen in another
 * uploader's allegiance has a name, race and gender, and null for the rest.
 */
export function parseTreeStatsRecord(raw: unknown): ParsedRecord | null {
  const r = obj(raw);
  if (!r || !str(r.name) || !str(r.server) || !str(r.race)) return null;
  const bornAt = parseRecordTime(r.birth);
  const createdAt = parseRecordTime(r.created_at);
  const recordedAt = parseRecordTime(r.updated_at);
  if ((createdAt ?? 0) >= RETAIL_CLOSED_MS || (bornAt ?? 0) >= RETAIL_CLOSED_MS) return { status: 'not_retail' };

  const attribs = obj(r.attribs);
  const properties = obj(r.properties);
  let startingAttributes: Record<AttributeKey, number> | null = {} as Record<AttributeKey, number>;
  const innateAugmentations: Partial<Record<AttributeKey, number>> = {};
  for (const k of ATTRIBUTES) {
    const v = int(obj(attribs?.[k])?.creation);
    if (v === null || v < 1) startingAttributes = null;
    else if (startingAttributes) startingAttributes[k] = v;
    const bought = int(properties?.[String(INNATE_AUGMENTATION_PROPERTY[k])]);
    if (bought !== null && bought > 0) innateAugmentations[k] = bought;
  }
  const skills: RetailSkill[] = [];
  for (const [key, v] of Object.entries(obj(r.skills) ?? {})) {
    const s = obj(v);
    const training = s?.training === 'Specialized' ? 'specialized' : s?.training === 'Trained' ? 'trained' : null;
    if (training && /^[a-z_]{1,40}$/.test(key)) skills.push({ key, training, base: int(s?.base) ?? 0 });
  }
  return {
    status: 'found',
    character: {
      name: str(r.name), server: str(r.server), race: str(r.race), gender: str(r.gender),
      level: int(r.level), bornAt, recordedAt,
      changedAfterShutdown: recordedAt === null || recordedAt >= RETAIL_CLOSED_MS,
      startingAttributes, innateAugmentations, skills,
    },
  };
}

/** The typed name with plain apostrophes and single spaces. */
export function cleanName(typed: string): string {
  return typed.replace(/[\u2018\u2019\u00b4`]/g, "'").replace(/\s+/g, ' ').trim();
}

const decode = (s: string): string => {
  try { return decodeURIComponent(s.replace(/&#39;|&#x27;/gi, "'").replace(/&amp;/g, '&').replace(/\+/g, ' ')); } catch { return ''; }
};

/** The retail characters a search page links to whose name is `name` but for the case. */
export function searchMatches(html: string, name: string): { server: string; name: string }[] {
  const out = new Map<string, { server: string; name: string }>();
  for (const m of html.matchAll(/href=["']\/([^\/"'?#]+)\/([^\/"?#]+?)["'][\s>]/g)) {
    const server = decode(m[1]);
    const found = decode(m[2]);
    if (found.toLowerCase() === name.toLowerCase() && RETAIL_SERVERS.some((s) => s.id === server)) out.set(server, { server, name: found });
  }
  return [...out.values()];
}

export interface LookupOptions {
  fetch?: typeof fetch;
  /** Aborted when the player leaves the page. */
  signal?: AbortSignal;
  timeoutMs?: number;
  retryDelayMs?: number;
}

/** Look a name up on every retail server. Resolves always (an abort by the caller included: 'unavailable'). */
export async function lookupRetailCharacter(typedName: string, opts: LookupOptions = {}): Promise<RetailLookupResult> {
  const name = cleanName(typedName);
  if (!name) return { status: 'not_found' };
  if (opts.signal?.aborted) return { status: 'unavailable' };
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const ctl = new AbortController();
  const abort = (): void => ctl.abort();
  opts.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, opts.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  // The timeout also ends a fetch that ignores its signal.
  const gaveUp = new Promise<never>((_, reject) => { ctl.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
  gaveUp.catch(() => { /* raced below */ });

  /** The body, or null for a 404. One quiet retry per request. */
  const ask = async <T>(path: string, read: (r: Response) => Promise<T>): Promise<T | null> => {
    for (let retried = false; ; retried = true) {
      try {
        const res = await Promise.race([doFetch(`${TREESTATS_ORIGIN}${path}`, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal }), gaveUp]);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await Promise.race([read(res), gaveUp]);
      } catch (e) {
        if (retried || ctl.signal.aborted) throw e;
        await Promise.race([new Promise((r) => setTimeout(r, opts.retryDelayMs ?? LOOKUP_RETRY_DELAY_MS)), gaveUp]);
      }
    }
  };
  /** Every record asked for at once. What was found counts even when another server's answer failed. */
  const askAll = async (wanted: readonly { server: string; name: string }[]): Promise<RetailLookupResult> => {
    const answers = await Promise.all(wanted.map((w) =>
      ask<unknown>(`/${encodeURIComponent(w.server)}/${encodeURIComponent(w.name)}.json`, (r) => r.json())
        .then((raw) => (raw === null ? 'none' : parseTreeStatsRecord(raw) ?? 'failed'), () => 'failed' as const)));
    const characters = answers.flatMap((a) => (typeof a === 'object' && a.status === 'found' ? [a.character] : []));
    if (characters.length > 0) return { status: 'found', characters };
    if (answers.includes('failed')) return { status: 'unavailable' };
    return { status: answers.some((a) => typeof a === 'object') ? 'not_retail' : 'not_found' };
  };

  try {
    const exact = await askAll(RETAIL_SERVERS.map((s) => ({ server: s.id, name })));
    if (exact.status !== 'not_found') return exact;
    const page = await ask(`/search?server=All%20Servers&character=${encodeURIComponent(name)}`, (r) => r.text());
    const matches = page === null ? [] : searchMatches(page, name);
    return matches.length > 0 ? await askAll(matches) : exact;
  } catch {
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abort);
  }
}
