/**
 * RELEASE.error-reporting — crash reports to the bridge (`POST /client-errors`,
 * services/ws-tcp-bridge/src/clientErrors.ts), so failures on players'
 * machines are visible in the bridge logs.
 *
 * Each report carries the page's `trace` and the browser's `bid` (the ids the
 * pre-world reports use), never an address, account or password.
 *
 * Reported: uncaught errors, unhandled promise rejections, WebGL context
 * loss, and boot failures the page reports itself. Never reported: account
 * names, passwords, chat, or anything from the URL's query string (stripped
 * here and again on the bridge). One report per distinct error; repeats only
 * bump a count sent with the next distinct report, and a page sends at most
 * MAX_REPORTS.
 *
 * TELEMETRY.extension-errors — an uncaught error whose every URL (its source
 * and each stack frame that names one) is a browser extension's script is
 * not ours: it does not count toward reportCount (the first minute's
 * `errors`), and a page sends at most one, as kind `extension_error` with the
 * extension's id and its first frame, so we still see which extensions break
 * the page without alerting (2026-11-20 06:17Z, trace 88ff0efc576013bb: an
 * extension's executors/200.js rejected 121 times from the boot screen on).
 * Any other URL in the stack (our bundle, a blob: worker) keeps it ours.
 */
import { WindowCap } from './WindowCap.js';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import { BROWSER_ID_PATTERN } from './LoginTags.js';

/** The page trace's shape (PreworldReporter's trace; the bridge's TRACE_PATTERN). */
const TRACE_PATTERN = /^[a-z0-9]{8,32}$/;

export type ErrorKind = 'error' | 'unhandledrejection' | 'webglcontextlost' | 'boot' | 'extension_error';

export interface ErrorReport {
  kind: ErrorKind;
  /**
   * OBS.client-error-identity — the page's trace id (PreworldReporter.trace,
   * also on its client_preworld / client_world lines and its WebSocket URL),
   * so a crash or boot refusal joins the rest of that page's lines.
   */
  trace?: string;
  /** This browser profile's random id (LoginTags.browserId), as on login_refused / char_list: joins a refused boot to a later page of the same browser. */
  bid?: string;
  message: string;
  stack: string | null;
  source: string | null;
  line: number | null;
  column: number | null;
  build: string;
  screen: string;
  userAgent: string;
  count: number;
  /** BOOT.webgl2-diagnosis — on the boot report of a browser without WebGL 2: why (WebGlDiagnosis.ts). */
  webglCause?: string;
  /** The browser's creation-error statusMessage, clipped to plain characters. */
  webglStatus?: string;
  /** TELEMETRY.extension-errors — on an extension_error: the extension's id (its URL's host). */
  extensionId?: string;
}

export interface ErrorReporterOptions {
  /** Full POST URL, or null to report nothing (no bridge configured). */
  endpoint: string | null;
  build: string;
  /** The current screen name (launcher / char-select / world / …). */
  screen: () => string;
  userAgent?: string;
  /** As PreworldReporterOptions.send (TelemetryOutbox): a rejected promise keeps the report to go again. */
  send?: TelemetrySend;
  /**
   * OBS.client-error-identity — the page's trace id, read when each report is
   * built (main.ts: the PreworldReporter's, made just after this reporter).
   * Missing or malformed: no `trace`.
   */
  trace?: () => string | null | undefined;
  /** This browser profile's id (LoginTags.browserId); null when storage failed: no `bid`. */
  browserId?: string | null;
}

export const MAX_REPORTS = 20;

/** Browser warnings delivered as window errors that are not failures (see install()). */
export const BENIGN_ERROR = /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/;

/**
 * A browser extension's script URL (Chromium + new Edge, Firefox, Safari old and new, legacy Edge); group 1 is the
 * extension id. Safari 16.4+ masks an extension's frames as webkit-masked-url://hidden/ (id "hidden"; TrackJS's
 * extension-error filter drops the same three: trackjs.com/javascript-errors/chrome-extension/).
 */
const EXTENSION_URL = /^(?:(?:chrome|moz|safari|safari-web|ms-browser)-extension|webkit-masked-url):\/\/([^/\s)'"`:]*)/i;

/** Every URL-shaped token (scheme://…) in `text`; `<anonymous>` and native frames name none. */
function urlsIn(text: string): string[] {
  return text.match(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"`]*/gi) ?? [];
}

export interface ExtensionOrigin {
  /** The extension's id (its URL's host). */
  extensionId: string;
  /** The first stack line naming a URL, else the source URL. */
  firstFrame: string;
}

/**
 * TELEMETRY.extension-errors — the extension an uncaught error came from, or
 * null when it may be ours: it needs at least one URL (source or stack) and
 * every URL an extension's. Any other URL (http(s), blob:, …) is ours.
 */
export function extensionOrigin(stack: string | null | undefined, source: string | null | undefined): ExtensionOrigin | null {
  const urls = [...urlsIn(source ?? ''), ...urlsIn(stack ?? '')];
  if (urls.length === 0) return null;
  const ids = urls.map(u => EXTENSION_URL.exec(u)?.[1]);
  if (ids.some(id => id === undefined)) return null;
  const frame = (stack ?? '').split('\n').find(l => urlsIn(l).length > 0)?.trim() ?? source ?? '';
  return { extensionId: ids[0] ?? '', firstFrame: frame };
}

/** Drop query strings and fragments from URLs (they carried ?account=&password= in dev links). */
export function stripUrlQueries(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#'"`)]*)[?#][^\s'"`)]*?(?=(?::\d+){1,2}(?=[\s)'"`]|$)|[\s'"`)]|$)/gi, '$1');
}

/** Cap for a reported error message (head + marker + tail). */
export const ERROR_MESSAGE_MAX = 500;
const CLIP_MARKER = ' … ';

/**
 * Clip `text` to at most `max` chars keeping its head AND tail with a marker between
 * (TELEMETRY.error-message-tail). Firefox starts a TypeError with the uneval'd value
 * ("({0:3.36, 1:0.5, …}).getFrame is not a function"), so a head-only clip lost the
 * part naming what failed. Text within `max` is returned unchanged.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= CLIP_MARKER.length) return text.slice(0, max);
  const keep = max - CLIP_MARKER.length;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}${CLIP_MARKER}${text.slice(text.length - (keep - head))}`;
}

export class ErrorReporter {
  private readonly seen = new Map<string, number>();
  private readonly cap = new WindowCap(MAX_REPORTS);
  private reports = 0;
  private extensionSent = false;
  private readonly outbox: TelemetryOutbox;

  constructor(private readonly opts: ErrorReporterOptions) {
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, () => Date.now());
  }

  /** The bridge's report URL for a ws(s):// bridge URL (null when it isn't one). */
  static endpointFor(bridgeUrl: string): string | null {
    try {
      const u = new URL(bridgeUrl);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
      return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}/client-errors`;
    } catch { return null; }
  }

  /**
   * Every error the page reported (repeats and ones past MAX_REPORTS
   * included), sent or not: RELEASE.first-minute counts the errors in a
   * player's first minute in the world from it (WorldReporter).
   */
  get reportCount(): number { return this.reports; }

  report(kind: ErrorKind, message: string, detail: {
    stack?: string | null; source?: string | null; line?: number | null; column?: number | null;
    webglCause?: string | null; webglStatus?: string | null;
  } = {}): void {
    this.reports++;
    this.post(kind, message, detail);
  }

  /**
   * An uncaught error or rejection (install()'s listeners): one from a browser
   * extension's own script goes to reportExtension, everything else to report.
   */
  reportUncaught(kind: 'error' | 'unhandledrejection', message: string, detail: {
    stack?: string | null; source?: string | null; line?: number | null; column?: number | null;
  } = {}): void {
    const ext = extensionOrigin(detail.stack, detail.source);
    if (ext) this.reportExtension(message, ext, detail);
    else this.report(kind, message, detail);
  }

  /** TELEMETRY.extension-errors — not counted in reportCount; the page's first one is sent, later ones are dropped. */
  private reportExtension(message: string, ext: ExtensionOrigin, detail: { source?: string | null; line?: number | null; column?: number | null }): void {
    if (this.extensionSent) return;
    this.extensionSent = true;
    this.post('extension_error', message, { ...detail, stack: ext.firstFrame || null }, ext.extensionId || undefined);
  }

  private post(kind: ErrorKind, message: string, detail: {
    stack?: string | null; source?: string | null; line?: number | null; column?: number | null;
    webglCause?: string | null; webglStatus?: string | null;
  }, extensionId?: string): void {
    if (!this.opts.endpoint) return;
    const msg = clipMiddle(stripUrlQueries(String(message || 'Unknown error')), ERROR_MESSAGE_MAX);
    const source = detail.source ? stripUrlQueries(detail.source) : null;
    const key = `${kind}|${msg}|${source ?? ''}:${detail.line ?? ''}`;
    const prior = this.seen.get(key);
    if (prior !== undefined) { this.seen.set(key, prior + 1); return; }
    if (!this.cap.take(Date.now())) return;
    this.seen.set(key, 1);
    const trace = this.safeTrace();
    const bid = this.opts.browserId;
    const body: ErrorReport = {
      kind,
      ...(trace ? { trace } : {}),
      ...(typeof bid === 'string' && BROWSER_ID_PATTERN.test(bid) ? { bid } : {}),
      message: msg,
      stack: detail.stack ? stripUrlQueries(detail.stack).slice(0, 4000) : null,
      source,
      line: detail.line ?? null,
      column: detail.column ?? null,
      build: this.opts.build,
      screen: this.safeScreen(),
      userAgent: (this.opts.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')).slice(0, 300),
      count: 1,
      ...(detail.webglCause ? { webglCause: detail.webglCause.slice(0, 32) } : {}),
      ...(detail.webglStatus ? { webglStatus: stripUrlQueries(detail.webglStatus).slice(0, 120) } : {}),
      ...(extensionId ? { extensionId: extensionId.slice(0, 80) } : {}),
    };
    this.outbox.retry();
    this.outbox.post(this.opts.endpoint, JSON.stringify(body));
  }

  private safeTrace(): string | null {
    try {
      const t = this.opts.trace?.();
      return typeof t === 'string' && TRACE_PATTERN.test(t) ? t : null;
    } catch { return null; }
  }

  private safeScreen(): string {
    try { return this.opts.screen(); } catch { return 'unknown'; }
  }

  /** Listen for uncaught errors and unhandled rejections on `win`. */
  install(win: Pick<Window, 'addEventListener'>): void {
    // Reports the network refused go again when it is back, as the page leaves, and before the next report.
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    win.addEventListener('error', (ev: Event) => {
      const e = ev as ErrorEvent;
      if (!e.message && !e.error) return; // a resource load error (img/script 404), not a script error
      // Chrome raises a benign window error when ResizeObserver callbacks change
      // layout within one frame; nothing failed (the first report from a real
      // player, 2026-10-12, was this). Not a crash: don't report it.
      if (BENIGN_ERROR.test(e.message ?? '')) return;
      this.reportUncaught('error', e.message || String(e.error), {
        stack: e.error instanceof Error ? e.error.stack ?? null : null,
        source: e.filename || null, line: e.lineno || null, column: e.colno || null,
      });
    });
    win.addEventListener('unhandledrejection', (ev: Event) => {
      const reason = (ev as PromiseRejectionEvent).reason;
      const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
      this.reportUncaught('unhandledrejection', message, { stack: reason instanceof Error ? reason.stack ?? null : null });
    });
  }

  /** Report a lost WebGL context on `canvas` (GPU reset, driver crash, out of memory). */
  watchCanvas(canvas: Pick<HTMLCanvasElement, 'addEventListener'>): void {
    canvas.addEventListener('webglcontextlost', () => this.report('webglcontextlost', 'WebGL context lost'));
  }
}
