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
 */

/** What the bridge accepts for `src` (clientPreworld.ts VISIT_SOURCE_PATTERN). */
export const VISIT_SOURCE_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}$/;

/** Name endings that belong to private networks, not the public web. */
const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.test', '.invalid', '.example', '.onion'];

/** The last two labels of a host ('next.playwebac.com' → 'playwebac.com'). */
function site(host: string): string {
  return host.split('.').slice(-2).join('.');
}

/**
 * The visit's source token from `document.referrer` and the page's own host.
 * Never throws; anything unreadable is 'other'.
 */
export function visitSource(referrer: string | null | undefined, ownHost: string): string {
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
