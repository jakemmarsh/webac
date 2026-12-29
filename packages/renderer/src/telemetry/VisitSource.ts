/**
 * OBS.visit-source — where a visit came from, as one coarse token on the
 * page's first pre-world report (PreworldReporter `src`; the bridge's
 * clientPreworld.ts re-validates it).
 *
 * Kept as anonymous as it can be and still answer "which sites send people":
 * the referring page's HOST NAME only, never its path, query or fragment, and
 * nothing is stored in the browser (no cookie, no localStorage, no id). A host
 * that could name a private network (an address literal, a single-label or
 * intranet name) is reported as 'other'. The tokens:
 *   'direct'    no referrer (typed, bookmarked, or an app / site that sends none)
 *   'internal'  one of our own pages (the site's pages link to the game)
 *   'other'     a referrer that is not a public web host
 *   <host>      e.g. 'reddit.com', 'google.com' (lowercase, leading 'www.' dropped)
 *   via-<tag>   a link we tagged ourselves, `?from=<tag>` (OBS.visit-tag): 'via-discord'.
 *               Most apps (Discord, Reddit's, mail) send no referrer, so their visits read
 *               'direct'; a tagged link names the place it was posted. The tag is a short
 *               word we chose, never anything about the visitor, and it wins over the referrer.
 *               A tag has no dot, a host always has one, so the two cannot be confused.
 */

/** What the bridge accepts for `src` (clientPreworld.ts VISIT_SOURCE_PATTERN). */
export const VISIT_SOURCE_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}$/;

/** Name endings that belong to private networks, not the public web. */
const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.test', '.invalid', '.example', '.onion'];

/** The last two labels of a host ('next.playwebac.com' → 'playwebac.com'). */
function site(host: string): string {
  return host.split('.').slice(-2).join('.');
}

/** A link tag: lowercase letters, digits and hyphens, at most 24. */
const VISIT_TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
/** The query parameter a tagged link carries. */
export const VISIT_TAG_PARAM = 'from';

/** The tag of a tagged link's query string ('?from=Discord' → 'discord'), or null when it has none or it is not a tag. */
export function visitTag(search: string | null | undefined): string | null {
  if (typeof search !== 'string' || search === '') return null;
  let raw: string | null;
  try { raw = new URLSearchParams(search).get(VISIT_TAG_PARAM); } catch { return null; }
  const tag = (raw ?? '').trim().toLowerCase();
  return VISIT_TAG_PATTERN.test(tag) ? tag : null;
}

/**
 * The visit's source token from `document.referrer`, the page's own host and
 * its query string (a tagged link's `?from=`). Never throws; anything
 * unreadable is 'other'.
 */
export function visitSource(referrer: string | null | undefined, ownHost: string, search?: string | null): string {
  const tag = visitTag(search);
  if (tag) return `via-${tag}`;
  if (typeof referrer !== 'string' || referrer.trim() === '') return 'direct';
  let url: URL;
  try { url = new URL(referrer); } catch { return 'other'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'other';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const own = ownHost.toLowerCase().replace(/:\d+$/, '');
  if (host === own || (own.includes('.') && !/^[\d.]+$/.test(own) && site(host) === site(own))) return 'internal';
  // An address literal, a single-label name or an intranet name could identify a private network.
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return 'other';
  if (!/[a-z]{2,}$/.test(host)) return 'other';
  const name = host.replace(/^www\./, '');
  return VISIT_SOURCE_PATTERN.test(name) ? name : 'other';
}
