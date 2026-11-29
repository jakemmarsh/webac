/**
 * Mega public-file API: one anonymous `g` call returns the file size and a
 * temporary download URL on a mega storage host. The URL comes back as
 * http://; it is rewritten to https:// (the storage hosts serve both, with
 * Access-Control-Allow-Origin: *), so the page stays secure-context clean.
 */
import { MEGA_ARCHIVE } from './pins.js';
import { abortableSleep } from './throttle.js';
import { MegaPermanentError } from './errors.js';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface MegaDownloadTarget { url: string; size: number }

/** Mega's request sequence number (`id=`); any increasing integer works. */
let requestSeq = 1;

const MEGA_ERRORS: Record<number, string> = {
  [-2]: 'mega rejected the request',
  [-3]: 'mega is busy (try again)',
  [-4]: 'mega rate limit reached',
  [-9]: 'the archive is no longer on mega (link removed)',
  [-11]: 'access to the archive was denied by mega',
  [-16]: 'the archive was taken down on mega',
  [-17]: 'mega bandwidth quota exceeded (try again later)',
  [-18]: 'mega is temporarily unavailable',
};

export function megaErrorText(code: number): string {
  return MEGA_ERRORS[code] ?? `mega error ${code}`;
}

/** Codes no retry can change: the link is gone, taken down, access denied, quota, or a bad request. */
export const PERMANENT_MEGA_CODES: readonly number[] = [-2, -9, -11, -16, -17];
const RETRYABLE_MEGA_CODES: readonly number[] = [-3, -4, -18];

/**
 * Resolve the download URL. Mega's "busy" answers are retried here; a
 * permanent answer throws MegaPermanentError with mega's own meaning, which
 * callers must not retry.
 */
export async function resolveMegaDownload(fetchFn: FetchFn, signal?: AbortSignal, attempts = 4): Promise<MegaDownloadTarget> {
  let lastErr = 'mega did not answer';
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await abortableSleep(500 * 2 ** i, signal);
    let body: unknown;
    try {
      const res = await fetchFn(`${MEGA_ARCHIVE.apiUrl}?id=${requestSeq++}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ a: 'g', g: 1, p: MEGA_ARCHIVE.handle }]),
        signal,
      });
      if (!res.ok) { lastErr = `mega answered HTTP ${res.status}`; continue; }
      body = await res.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = `could not reach mega (${(e as Error).message})`;
      continue;
    }
    const first = Array.isArray(body) ? body[0] : body;
    const code = typeof first === 'number' ? first : typeof (first as { e?: unknown })?.e === 'number' ? (first as { e: number }).e : null;
    if (code !== null) {
      lastErr = megaErrorText(code);
      if (RETRYABLE_MEGA_CODES.includes(code)) continue;
      if (PERMANENT_MEGA_CODES.includes(code)) throw new MegaPermanentError(lastErr);
      continue;
    }
    const o = first as { s?: unknown; g?: unknown };
    if (typeof o?.g !== 'string' || typeof o.s !== 'number') { lastErr = 'mega gave no download address'; continue; }
    if (o.s !== MEGA_ARCHIVE.size) throw new MegaPermanentError(`the archive on mega is ${o.s} bytes, expected ${MEGA_ARCHIVE.size}: it has changed, so DreamWeave will not use it`);
    return { url: o.g.replace(/^http:\/\//i, 'https://'), size: o.s };
  }
  throw new Error(lastErr);
}
