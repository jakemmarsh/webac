/**
 * AGENT.hosted-mcp-connector — "Connect <AI app>", the page an AI app's connect
 * button opens (the bridge's /oauth/authorize redirects to
 * playwebac.com/?connect=<request>). Drawn like the launcher, from the same
 * pre-world DAT art (layout 0x21000004 backdrop, the DialogFactory plate, the
 * ENTER ellipse and the 0x100002d1 plates, the AC bitmap fonts):
 *
 *   waiting  the pairing code to type in game chat (/automation pair ABC-123),
 *            polled until the game has sent it. The command is selectable text
 *            over the bitmap font, and COPY (the CREDITS slot) copies it;
 *   paired   who the AI would play; ALLOW (the ENTER ellipse) / DENY, and the
 *            character scope (ONLY ONE / ANY ONE) on the CUSTOM… slot when a character is in the world;
 *   then     back to the AI app (its OAuth callback), or "expired".
 *
 * No login happens here: the game tab the player logged in sends the code,
 * so this page never sees a password. It only talks to the configured
 * bridge, and only ever navigates to a known AI app's own address or this computer.
 */
import { CHARSEL_LAYOUT, LAUNCHER_TEXT, coverLauncherBakedLabels, launcherPlateButton, wrapLines, type LauncherKit } from './LauncherScreen.js';
import { descRef } from '../ui/DatTextStyle.js';
import { FROM_THIS_COMPUTER, UNNAMED_AI, isAppReturn, shortHost } from '@ac/shared';
import { CONNECT_RETRY_MS, CONNECT_STATUS_MAX_FAILURES } from '../session/RetryPolicy.js';

const EL_WORLD_BOX = 0x1000039b;
const EL_LIST = 0x1000039c;
const EL_DELETE = 0x1000039f;
const EL_ENTER = 0x100003a2;
const EL_CREDITS = 0x100003a3;
const EL_EXIT = 0x100003a4;
const BUTTON_IDS = [0x1000039e, EL_DELETE, 0x100003a0, EL_ENTER, 0x100003a3, EL_EXIT];
const UI_STATE_DISABLED = 0xd;
const PLATE_FACES: [number, number, number] = [0x06004c9e, 0x06004c9f, 0x06004ca0];
/** The pairing plate: the left column (clear of the logo, which starts at x ~288), above the ENTER ellipse's rim (y 312). */
const PLATE = { x: 21, y: 22, w: 256, h: 284 };
const PAD = 14;

export interface ConnectStatus {
  state: 'waiting' | 'paired' | 'expired';
  code?: string;
  client?: string;
  /** Where the answer goes, and whether that address proves the app's name. */
  from?: string;
  verified?: boolean;
  /** server:account, as the bridge keys it. */
  account?: string;
  character?: string | null;
  /** Multiboxing: every tab that typed the code (the first is `account` / `character`). */
  accounts?: Array<{ account: string; character: string | null }>;
}

export interface ConnectApi {
  status(req: string): Promise<ConnectStatus>;
  decide(req: string, approve: boolean, only: boolean): Promise<{ redirect?: string; error?: string }>;
  navigate(url: string): void;
  sleep(ms: number): Promise<void>;
  /** Put `text` on the clipboard; false when the browser refused. */
  copy(text: string): Promise<boolean>;
}

/** The clipboard API, else a selected text area and execCommand (older or locked-down browsers). */
export async function copyToClipboard(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    Object.assign(ta.style, { position: 'fixed', left: '-9999px', top: '0' });
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

export class ConnectAnswerError extends Error {
  constructor(readonly httpStatus: number | null) {
    super(httpStatus === null ? 'the pairing status was not readable' : `the pairing status call answered HTTP ${httpStatus}`);
    this.name = 'ConnectAnswerError';
  }
}

/** A status body as the bridge sends it (oauth.ts OAuthServer.status), or ConnectAnswerError. */
export function parseConnectStatus(body: unknown): ConnectStatus {
  const state = (body as { state?: unknown } | null)?.state;
  if (state !== 'waiting' && state !== 'paired' && state !== 'expired') throw new ConnectAnswerError(null);
  return body as ConnectStatus;
}

/** The bridge's pairing calls (oauthHttp.ts) from this page. */
export function bridgeConnectApi(origin: string, fetchImpl: typeof fetch = fetch.bind(globalThis), navigate: (url: string) => void = (u) => { window.location.href = u; }): ConnectApi {
  return {
    status: async (req) => {
      // A network failure (TypeError) propagates: poll() retries it.
      const resp = await fetchImpl(`${origin}/oauth/authorize/status?req=${encodeURIComponent(req)}`);
      if (!resp.ok) throw new ConnectAnswerError(resp.status);
      let body: unknown;
      try { body = await resp.json(); } catch { throw new ConnectAnswerError(null); }
      return parseConnectStatus(body);
    },
    decide: async (req, approve, only) => (await fetchImpl(`${origin}/oauth/authorize/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req, approve, only }),
    })).json() as Promise<{ redirect?: string; error?: string }>,
    navigate,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    copy: copyToClipboard,
  };
}

export type ConnectOutcome = 'allowed' | 'denied' | 'expired' | 'error';

/** The bridge answered, but has no pairing for this page (connector off, or not a status). */
export const CONNECT_NO_SERVICE_TEXT = 'This game server doesn\'t recognise this connect link. It may be from an older attempt, or the server may not take AI connections.';
/** Status calls kept failing. */
export const CONNECT_UNREACHABLE_TEXT = 'The game\'s server didn\'t answer, so this connect link can\'t be checked. It may have expired, or the server may be down.';

const HEADING_NAME_MAX = 24;

export class ConnectScreen {
  private status: ConnectStatus = { state: 'waiting' };
  private only = true;
  private phase: 'waiting' | 'paired' | 'leaving' | 'expired' | 'error' = 'waiting';
  private note: string | null = null;
  private plateEl: HTMLElement | null = null;
  private allowBtn: HTMLButtonElement | null = null;
  private scopeBtn: HTMLButtonElement | null = null;
  private denyBtn: HTMLButtonElement | null = null;
  private copyBtn: HTMLButtonElement | null = null;
  /** The drawn lines' signature: polling redraws only on a change, so a selection survives. */
  private drawn = '';
  private copied = false;
  private finish: ((o: ConnectOutcome) => void) | null = null;

  constructor(private readonly kit: LauncherKit, private readonly api: ConnectApi, private readonly req: string) {}

  /** Draw the screen and resolve when the browser goes back to the AI app (or the pairing ends). */
  run(): Promise<ConnectOutcome> {
    const done = new Promise<ConnectOutcome>((r) => { this.finish = r; });
    this.build();
    void this.poll();
    return done;
  }

  private get dim(): string | undefined { return this.kit.textColor(LAUNCHER_TEXT.button, UI_STATE_DISABLED) ?? undefined; }
  private get accountName(): string { const a = this.status.account ?? ''; return a.slice(a.lastIndexOf(':') + 1); }
  private get client(): string { return this.status.client || UNNAMED_AI; }
  /** An app at a web address webAC doesn't know: it goes by that address (aiApps.ts), on a line of its own under the heading. */
  private get unknownSite(): boolean { return this.status.verified === false && !!this.status.from && this.status.from !== FROM_THIS_COMPUTER; }
  /** That address on one line, cut at its start: the box clips its right edge, and the end says whose site it is. */
  private siteLine(ref: string): string {
    const host = this.client.replace(/^…/, '');
    let t = this.client;
    for (let n = host.length; n > 8 && (this.kit.measure(ref, t) ?? 0) > PLATE.w - 2 * PAD; ) t = shortHost(host, n--);
    return t;
  }
  /** The heading's name: a program names itself at any length, and a third line pushed the last one out of the box. */
  private get headingName(): string { const n = this.client; if (this.unknownSite) return 'this app'; return n.length > HEADING_NAME_MAX ? `${n.slice(0, HEADING_NAME_MAX - 1).trimEnd()}…` : n; }
  /** The app's name inside a sentence. */
  private get ai(): string { return this.status.client || 'your AI'; }

  private async poll(): Promise<void> {
    let failures = 0;
    for (;;) {
      let s: ConnectStatus;
      try {
        s = await this.api.status(this.req);
      } catch (e) {
        // The bridge answered without a status (no pairing service there): say so, don't retry forever.
        if (e instanceof ConnectAnswerError) { this.fail(CONNECT_NO_SERVICE_TEXT); return; }
        // Unreachable: retry a while (a bridge restart takes seconds), then stop. A browser can't tell an
        // unreachable bridge from one that refuses the call cross-origin (a bridge without the connector
        // answers its 404 with no CORS header), so the last word covers an unknown link too.
        failures++;
        if (failures >= CONNECT_STATUS_MAX_FAILURES) { this.fail(CONNECT_UNREACHABLE_TEXT); return; }
        this.note = 'Can\'t reach the game\'s server; retrying…';
        this.render();
        await this.api.sleep(CONNECT_RETRY_MS);
        continue;
      }
      failures = 0;
      this.status = { ...this.status, ...s };
      this.note = null;
      if (s.state === 'expired') { this.phase = 'expired'; this.render(); this.finish?.('expired'); return; }
      if (s.state === 'paired' && this.phase === 'waiting') { this.phase = 'paired'; this.only = !!s.character; }
      // Paired: keep polling, so another tab typing the same code (multiboxing) shows up before ALLOW.
      if (this.phase !== 'waiting' && this.phase !== 'paired') return;
      this.render();
      await this.api.sleep(1500);
    }
  }

  /** End on the error plate with `note` (no retry: start again from the AI app). */
  private fail(note: string): void {
    this.phase = 'error';
    this.note = note;
    this.render();
    this.finish?.('error');
  }

  private async decide(approve: boolean): Promise<void> {
    if (this.phase !== 'paired') return;
    this.phase = 'leaving';
    this.render();
    let r: { redirect?: string; error?: string };
    try { r = await this.api.decide(this.req, approve, approve && this.only); } catch (e) { r = { error: (e as Error).message || 'network error' }; }
    if (r.redirect && isAppReturn(r.redirect)) {
      this.api.navigate(r.redirect);
      this.finish?.(approve ? 'allowed' : 'denied');
      return;
    }
    this.phase = 'error';
    this.note = r.error ?? 'the answer from the server was not an AI app\'s address';
    this.render();
    this.finish?.('error');
  }

  // ─── Building ─────────────────────────────────────────

  private build(): void {
    const mount = this.kit.prepareScreen();
    const inner = document.createElement('div');
    inner.id = 'launcher-inner';
    inner.dataset.mode = 'connect';
    Object.assign(inner.style, { position: 'absolute', left: '0', top: '0', width: '800px', height: '600px', overflow: 'hidden' });
    this.kit.attachScale(inner);
    mount.appendChild(inner);
    const lh = this.kit.renderLayout(inner, BUTTON_IDS);
    // No world box or character list here: the plate takes the left column.
    for (const id of [EL_WORLD_BOX, EL_LIST]) { const el = lh?.elements.get(id); if (el) el.style.display = 'none'; }
    const main = lh?.elements.get(0x1000039a);
    if (main && (!main.style.backgroundImage || main.style.backgroundImage === 'none')) {
      const bg = this.kit.texUrl(0x06007576);
      if (bg) Object.assign(main.style, { backgroundImage: `url(${bg})`, backgroundSize: '800px 600px' });
    }
    coverLauncherBakedLabels(this.kit, inner);

    const plate = this.kit.plate(PLATE.w, PLATE.h);
    plate.classList.add('connect-plate');
    plate.setAttribute('aria-live', 'polite');
    Object.assign(plate.style, { position: 'absolute', left: `${PLATE.x}px`, top: `${PLATE.y}px`, zIndex: '2', overflow: 'hidden' });
    this.plateEl = plate;
    inner.appendChild(plate);

    this.allowBtn = launcherPlateButton(this.kit, inner, EL_ENTER, 239, 289, 211, 211, 'ALLOW', LAUNCHER_TEXT.enter, [0x06004cb2, 0x06004cb3, 0x06004cb3], () => void this.decide(true));
    this.allowBtn.classList.add('connect-allow');
    this.allowBtn.setAttribute('aria-label', 'Allow the AI to play');
    this.scopeBtn = launcherPlateButton(this.kit, inner, EL_DELETE, 36, 522, 170, 99, 'ONLY ONE', LAUNCHER_TEXT.button, PLATE_FACES, () => { this.only = !this.only; this.render(); });
    this.scopeBtn.classList.add('connect-scope');
    this.denyBtn = launcherPlateButton(this.kit, inner, EL_EXIT, 615, 522, 170, 99, 'DENY', descRef(CHARSEL_LAYOUT, EL_EXIT), PLATE_FACES, () => void this.decide(false));
    this.denyBtn.classList.add('connect-deny');
    this.copyBtn = launcherPlateButton(this.kit, inner, EL_CREDITS, 465, 522, 170, 99, 'COPY', descRef(CHARSEL_LAYOUT, EL_CREDITS), PLATE_FACES, () => void this.copyCommand());
    this.copyBtn.classList.add('connect-copy');
    this.copyBtn.setAttribute('aria-label', 'Copy the pairing command');
    this.render();
  }

  private label(btn: HTMLButtonElement | null, text: string, ref: string, enabled: boolean): void {
    if (!btn) return;
    const span = this.kit.text(text, ref, enabled ? {} : { state: UI_STATE_DISABLED, color: this.dim });
    span.dataset.acDesc = ref;
    btn.replaceChildren(span);
    btn.disabled = !enabled;
    btn.style.cursor = enabled ? 'pointer' : 'default';
    this.kit.justifyLabel(btn);
  }

  /** The command to type in game chat, once the code is known. */
  get command(): string | null {
    const c = this.status.code;
    return c ? `/automation pair ${c.slice(0, 3)}-${c.slice(3)}` : null;
  }

  private async copyCommand(): Promise<void> {
    const cmd = this.command;
    if (!cmd || this.phase !== 'waiting') return;
    const ok = await this.api.copy(cmd);
    this.copied = ok;
    this.note = ok ? null : 'Copy didn\'t work here: select the command above and copy it.';
    this.render();
  }

  /** The plate's lines for the current phase: [text, style, colour?]; `select` marks the command (selectable text). */
  lines(): Array<{ text: string; ref: string; color?: string; gap?: number; select?: boolean }> {
    const body = LAUNCHER_TEXT.body;
    const out: Array<{ text: string; ref: string; color?: string; gap?: number; select?: boolean }> = [];
    const para = (text: string, ref = body, color?: string, gap = 0) => {
      const w = PLATE.w - 2 * PAD;
      wrapLines(text, w, 6, (t) => this.kit.measure(ref, t)).forEach((l, i) => out.push({ text: l, ref, color, gap: i === 0 ? gap : 0 }));
    };
    const code = this.status.code ? `${this.status.code.slice(0, 3)}-${this.status.code.slice(3)}` : '…';
    switch (this.phase) {
      case 'waiting':
        para(`Connect ${this.headingName}`, LAUNCHER_TEXT.title);
        // A program on this computer names itself; a known app's address proves its name (aiApps.ts).
        if (this.unknownSite) { para(this.siteLine(body), body, undefined, 4); para('webAC doesn\'t know it. Go on only if you started this yourself.', body); }
        else if (this.status.verified === false) para('That is the name a program on this computer gives itself.', body, this.dim, 4);
        para('Log in to the game with the character it should play, in another tab, then type this in chat:', body, undefined, 8);
        out.push({ text: `/automation pair ${code}`, ref: LAUNCHER_TEXT.title, gap: 10, select: true });
        para('Then say Yes in the game. The code lasts 10 minutes. No password is asked for or kept.', body, this.dim, 10);
        para(this.note ?? (this.copied ? 'Copied. Paste it into the game\'s chat. Waiting for the code from the game…' : 'Waiting for the code from the game…'), body, this.dim, 10);
        break;
      case 'paired':
      case 'leaving': {
        const accts = this.status.accounts ?? [{ account: this.status.account ?? '', character: this.status.character ?? null }];
        if (accts.length > 1) {
          const name = (a: string) => a.slice(a.lastIndexOf(':') + 1);
          const chars = accts.map((a) => a.character).filter((c): c is string => !!c);
          para(`Let ${this.headingName} play?`, LAUNCHER_TEXT.title);
          if (this.unknownSite) { para(this.siteLine(body), body, undefined, 4); para('webAC doesn\'t know it. ALLOW only if you started this yourself.', body); }
          para(`Accounts: ${accts.map((a) => (a.character ? `${name(a.account)} (${a.character})` : name(a.account))).join(', ')}`, body, undefined, 8);
          para(chars.length && this.only ? `It may play only ${chars.join(', ')}.` : 'It may play any character on these accounts.', body, undefined, 8);
          if (chars.length) para('ONLY ONE / ANY ONE (bottom left) switches between these characters and any of yours.', body, this.dim);
          if (this.phase === 'paired') para(`Another account too? Type /automation pair ${code} in its tab.`, body, this.dim, 8);
          para(this.phase === 'leaving' ? `Returning to ${this.ai}…` : 'Press ALLOW to let it play, or DENY.', body, undefined, 8);
          break;
        }
        const ch = this.status.character;
        para(`Let ${this.headingName} play?`, LAUNCHER_TEXT.title);
        if (this.unknownSite) { para(this.siteLine(body), body, undefined, 4); para('webAC doesn\'t know it. ALLOW only if you started this yourself.', body); }
        para(`Account: ${this.accountName}`, body, undefined, 8);
        if (ch) para(`In the world now: ${ch}`, body);
        para(ch && this.only ? `It may play only ${ch}.` : 'It may play any character on this account.', body, undefined, 8);
        // The plate buttons fit about 8 characters (CUSTOM…, CREDITS), so the scope button says ONLY ONE / ANY ONE.
        if (ch) para('ONLY ONE / ANY ONE (bottom left) switches between this character and any of yours.', body, this.dim);
        para(this.phase === 'leaving' ? `Returning to ${this.ai}…` : 'Press ALLOW to let it play, or DENY.', body, undefined, 8);
        // The unknown app's three lines leave room for one sentence here.
        para(this.unknownSite ? 'In the game, /automation unpair disconnects it.' : 'In the game, acting yourself takes control back; /automation pause stops it and /automation unpair disconnects it.', body, this.dim, 10);
        break;
      }
      case 'expired':
        // The bridge answers 'expired' for an id it never issued too (a mistyped or old link, or one from
        // before a bridge restart): pending pairings live in its memory.
        para('This pairing has expired', LAUNCHER_TEXT.title);
        para('Codes last 10 minutes, and a link from an earlier attempt no longer works. Start again from your AI app\'s connect button.', body, undefined, 8);
        break;
      case 'error':
        para('Couldn\'t connect', LAUNCHER_TEXT.title);
        para(this.note ?? 'Something went wrong.', body, undefined, 8);
        para('Start again from your AI app\'s connect button.', body, this.dim, 8);
        break;
    }
    return out;
  }

  private render(): void {
    const plate = this.plateEl;
    if (!plate) return;
    const lines = this.lines();
    const sig = JSON.stringify(lines);
    if (sig !== this.drawn) {
      this.drawn = sig;
      plate.querySelectorAll('.connect-line').forEach((n) => n.remove());
      let y = PAD;
      for (const l of lines) {
        y += l.gap ?? 0;
        const row = document.createElement('div');
        row.className = 'connect-line';
        const h = this.kit.lineHeight(l.ref) || 12;
        Object.assign(row.style, { position: 'absolute', left: `${PAD}px`, top: `${y}px`, whiteSpace: 'nowrap', pointerEvents: 'none' });
        row.appendChild(this.kit.text(l.text, l.ref, l.color ? { color: l.color } : {}));
        if (l.select) {
          // The bitmap font draws the look; a transparent copy of the same text on top is what a
          // selection (and copy) takes. The page itself turns selection off, so this turns it on.
          row.classList.add('connect-command');
          row.style.pointerEvents = 'auto';
          const sel = document.createElement('span');
          sel.className = 'connect-command-text';
          sel.textContent = l.text;
          Object.assign(sel.style, {
            position: 'absolute', left: '0', top: '0', width: `${PLATE.w - 2 * PAD}px`, height: `${h}px`, lineHeight: `${h}px`,
            color: 'transparent', userSelect: 'text', webkitUserSelect: 'text', cursor: 'text', whiteSpace: 'nowrap',
            fontFamily: 'Tahoma, Verdana, sans-serif', fontSize: `${Math.max(10, h - 4)}px`,
          });
          row.appendChild(sel);
        }
        plate.appendChild(row);
        y += h;
      }
    }
    if (this.copyBtn) {
      this.copyBtn.style.display = this.phase === 'waiting' ? 'flex' : 'none';
      if (this.phase === 'waiting') this.label(this.copyBtn, 'COPY', descRef(CHARSEL_LAYOUT, EL_CREDITS), !!this.command);
    }
    const decidable = this.phase === 'paired';
    this.label(this.allowBtn, 'ALLOW', LAUNCHER_TEXT.enter, decidable);
    this.label(this.denyBtn, 'DENY', descRef(CHARSEL_LAYOUT, EL_EXIT), decidable);
    const showScope = (this.phase === 'paired' || this.phase === 'leaving') && !!this.status.character;
    if (this.scopeBtn) {
      this.scopeBtn.style.display = showScope ? 'flex' : 'none';
      if (showScope) this.label(this.scopeBtn, this.only ? 'ONLY ONE' : 'ANY ONE', LAUNCHER_TEXT.button, decidable);
    }
  }
}
