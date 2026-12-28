/**
 * BUG.world-list-unreachable — failures that never reach the bridge, reported
 * through the web page's own origin instead.
 *
 * Production, 2026-10-19: a player's launcher read "The world list is
 * unavailable (Failed to fetch)", and two days of the bridge's nginx logs had
 * no failed GET /healthz or /servers from anyone but us: the request never got
 * there (an extension, a VPN, a DNS filter, the network). Every other report
 * (PreworldReporter, ErrorReporter) also goes to the bridge, so this kind of
 * failure was invisible. These reports go to the page's own origin,
 * `POST /__webac/report`, where a small Worker (deploy/web/cloudflare/
 * report-worker.mjs) logs one `web_report` line to Workers Logs with
 * Cloudflare's country / ASN / colo.
 *
 * Privacy: codes, counts, durations, the bridge's host name, the browser's
 * brand list and language, and the page's random `trace` / the browser
 * profile's random `bid` (the ids the bridge's client_preworld lines carry,
 * so a report joins them) only. No account, character, password or address
 * typed by the player (a custom bridge is never reported); Cloudflare sees
 * the client IP itself.
 */
import type { WorldListStep } from '../launcher/worldDirectory.js';
import { clipMiddle, stripUrlQueries } from './ErrorReporter.js';
import { BROWSER_ID_PATTERN } from './LoginTags.js';
import { TelemetryOutbox, defaultTelemetrySend } from './TelemetryOutbox.js';

/** The page trace's shape (PreworldReporter.trace). */
const TRACE_PATTERN = /^[a-z0-9]{8,32}$/;

export const WEB_REPORT_PATH = '/__webac/report';

/**
 * The web hosts that serve the report Worker (deploy/web/cloudflare/
 * wrangler.jsonc routes). Anywhere else (localhost, a self-hosted copy) the
 * route does not exist, so nothing is sent.
 */
export const WEB_REPORT_HOSTS: readonly string[] = ['playwebac.com', 'next.playwebac.com'];

export type WebReportKind = 'world_list_failed' | 'launcher_connect_failed';
/** The world-list step, or the game WebSocket that never opened (a launcher login's CantSocket). */
export type WebReportStep = WorldListStep | 'websocket';

export interface WebReport {
  kind: WebReportKind;
  build: string;
  attempts: number;
  elapsedMs: number;
  failedStep: WebReportStep | null;
  errorName: string | null;
  errorMessage: string | null;
  online: boolean | null;
  bridgeHost: string | null;
  ua: string;
  lang: string | null;
  /** OBS.client-error-identity — the page's trace id (PreworldReporter.trace), when well formed. */
  trace?: string;
  /** This browser profile's random id (LoginTags.browserId), when well formed. */
  bid?: string;
}

export interface WebReportInput {
  kind: WebReportKind;
  build: string;
  attempts: number;
  elapsedMs: number;
  failedStep: WebReportStep | null;
  /** The underlying error (WorldDirectoryError.cause for a world-list load). */
  error: unknown;
  /** The bridge URL the request went to (ws:// / wss://); only its host is reported. */
  bridgeUrl: string;
  /** The page's trace id (PreworldReporter.trace); dropped unless well formed. */
  trace?: string | null;
  /** This browser profile's id (LoginTags.browserId); dropped unless well formed. */
  bid?: string | null;
}

type NavLike = {
  onLine?: boolean;
  userAgent?: string;
  language?: string;
  userAgentData?: { brands?: ReadonlyArray<{ brand: string; version: string }> };
};

const MESSAGE_MAX = 120;
const UA_MAX = 160;

function hostOf(url: string): string | null {
  try { return new URL(url).hostname || null; } catch { return null; }
}

/** The browser as a short string: userAgentData's brand list when present, else the userAgent (≤160 chars). */
export function browserBrand(nav: NavLike | null | undefined): string {
  const brands = nav?.userAgentData?.brands;
  const s = Array.isArray(brands) && brands.length
    ? brands.map((b) => `${b.brand}/${b.version}`).join(', ')
    : (nav?.userAgent ?? '');
  return s.slice(0, UA_MAX);
}

/** The report body for `input` (a closed set of fields; strings bounded). */
export function buildWebReport(input: WebReportInput, nav: NavLike | null | undefined): WebReport {
  const err = input.error as { name?: unknown; message?: unknown } | null | undefined;
  const name = typeof err?.name === 'string' && err.name ? err.name.slice(0, 40) : null;
  const message = typeof err?.message === 'string' && err.message ? clipMiddle(stripUrlQueries(err.message), MESSAGE_MAX) : null;
  return {
    kind: input.kind,
    build: input.build.slice(0, 40),
    attempts: Math.max(0, Math.round(input.attempts)),
    elapsedMs: Math.max(0, Math.round(input.elapsedMs)),
    failedStep: input.failedStep,
    errorName: name,
    errorMessage: message,
    online: typeof nav?.onLine === 'boolean' ? nav.onLine : null,
    bridgeHost: hostOf(input.bridgeUrl),
    ua: browserBrand(nav),
    lang: typeof nav?.language === 'string' ? nav.language.slice(0, 35) : null,
    ...(typeof input.trace === 'string' && TRACE_PATTERN.test(input.trace) ? { trace: input.trace } : {}),
    ...(typeof input.bid === 'string' && BROWSER_ID_PATTERN.test(input.bid) ? { bid: input.bid } : {}),
  };
}

/** The report URL for a page at `pageUrl`, or null where no report Worker serves it. */
export function webReportUrl(pageUrl: string, hosts: readonly string[] = WEB_REPORT_HOSTS): string | null {
  try {
    const u = new URL(pageUrl);
    if (u.protocol !== 'https:' || !hosts.includes(u.hostname)) return null;
    return `${u.origin}${WEB_REPORT_PATH}`;
  } catch {
    return null;
  }
}

/** What sendWebReport posts through (TelemetryOutbox). */
export type WebReportOutbox = Pick<TelemetryOutbox, 'post' | 'retry'>;

/**
 * Send `report` to the page's own origin through `outbox` (TelemetryOutbox:
 * keepalive fetch, a refused report held and sent again with the same `eid`
 * and its `lateMs`; sendBeacon only while the page unloads). Returns false
 * when nothing was sent (not a reporting host). Never throws.
 *
 * BUG.hidden-offline-telemetry-lost (2026-11-29): these used to go by
 * sendBeacon first, never retried. They report a network that failed (the
 * world list, a launcher socket that never opened), which is when a beacon
 * is most likely to go nowhere.
 */
export function sendWebReport(report: WebReport, pageUrl: string, outbox: WebReportOutbox, hosts?: readonly string[]): boolean {
  const url = webReportUrl(pageUrl, hosts);
  if (!url) return false;
  try {
    outbox.retry();
    outbox.post(url, JSON.stringify(report));
    return true;
  } catch {
    return false;
  }
}

let pageOutbox: TelemetryOutbox | null = null;

/** The page's one web-report outbox: online → retry, and on hide / pagehide (the reporters' model). */
function webReportOutbox(): TelemetryOutbox {
  if (pageOutbox) return pageOutbox;
  const box = new TelemetryOutbox(defaultTelemetrySend, () => Date.now(), true);
  pageOutbox = box;
  try {
    box.install(window);
    window.addEventListener('pagehide', () => box.retry(true));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') box.retry(true); });
  } catch { /* not a browser page */ }
  return box;
}

/**
 * The launcher's world-list failure (LauncherScreen.onWorldListFailed): the
 * step and cause from loadWorldDirectory's WorldDirectoryError.
 */
export function worldListFailedReport(
  f: { attempts: number; elapsedMs: number; error: unknown }, bridgeUrl: string, build: string,
): WebReportInput {
  const e = f.error as { step?: unknown; cause?: unknown } | null | undefined;
  const step = e?.step === 'healthz' || e?.step === 'servers' || e?.step === 'json' ? e.step : null;
  return {
    kind: 'world_list_failed', build, attempts: f.attempts, elapsedMs: f.elapsedMs,
    failedStep: step, error: step && e?.cause !== undefined ? e.cause : f.error, bridgeUrl,
  };
}

/**
 * A launcher login whose game socket never opened (ID_NetError_CantSocket),
 * to the page's own bridge. Null for any other failure (the bridge saw those
 * and logs them) and for a custom bridge (an address the player typed).
 */
export function launcherConnectFailedReport(f: {
  netErrorId: string | null; connectUrl: string; bridgeUrl: string; sinceLoginMs: number; build: string;
  /** The opens that failed, the quiet retries included (UX.first-open-retry). */
  attempts?: number;
}): WebReportInput | null {
  if (f.netErrorId !== 'ID_NetError_CantSocket') return null;
  const host = hostOf(f.connectUrl);
  if (!host || host !== hostOf(f.bridgeUrl)) return null;
  return {
    kind: 'launcher_connect_failed', build: f.build, attempts: f.attempts ?? 1, elapsedMs: f.sinceLoginMs,
    failedStep: 'websocket', error: { name: 'NetError', message: f.netErrorId }, bridgeUrl: f.bridgeUrl,
  };
}

/** Build and send one report from the running page (main.ts). */
export function reportFromPage(input: WebReportInput): boolean {
  if (typeof window === 'undefined') return false;
  if (!webReportUrl(window.location.href)) return false;
  return sendWebReport(buildWebReport(input, navigator as NavLike), window.location.href, webReportOutbox());
}
