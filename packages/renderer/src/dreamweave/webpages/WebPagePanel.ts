/**
 * DreamWeave fork: a framed website page (Abilities, Market) over the game view, or, when no sign-in URL could be had,
 * a short message with a button that opens the plain page in a browser tab.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';

export const WEB_PANEL_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups';
export const WEB_PANEL_ROOT_ID = 'dw-webpage-panel';
const STYLE_ID = 'dw-webpage-panel-style';

export interface WebPagePanelOpts {
  /** The sign-in URL to frame, or null when the code could not be had. */
  url: string | null;
  /** Opened in a browser tab by the failure variant: the plain page URL, no code. */
  fallbackUrl: string;
  message?: string;
}

function css(): string {
  const r = `#${WEB_PANEL_ROOT_ID}`;
  return `
${r}{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(960px,92vw);height:min(720px,86vh);display:flex;flex-direction:column;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.7);color:#e9e1c8;font:14px/1.4 Inter,system-ui,sans-serif}
${r} .dwwp-bar{display:flex;justify-content:flex-end;padding:4px}
${r} button{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:4px 10px;font:inherit}
${r} iframe{flex:1;border:0;background:#fff;border-radius:0 0 8px 8px}
${r} .dwwp-msg{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center}
`;
}

/** One panel at a time: the open one's close(), run before another opens so its key listener goes too. */
let closeCurrent: (() => void) | null = null;

/** Closes the open panel, if any, and releases its key listener (main.ts teardownWorldState: a logout or character switch). */
export function closeWebPagePanel(): void {
  closeCurrent?.();
}

export function openWebPagePanel(doc: Document, host: HTMLElement, opts: WebPagePanelOpts): { close(): void } {
  closeCurrent?.();
  doc.getElementById(WEB_PANEL_ROOT_ID)?.remove();
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css();
    (doc.head ?? doc.body).appendChild(style);
  }
  const root = doc.createElement('div');
  root.id = WEB_PANEL_ROOT_ID;
  root.style.zIndex = zLayer(ZLayer.MODAL_CONTENT);
  root.setAttribute('role', 'dialog');
  root.tabIndex = -1;

  const bar = doc.createElement('div');
  bar.className = 'dwwp-bar';
  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dwwp-close';
  closeBtn.textContent = 'Close';
  closeBtn.setAttribute('aria-label', 'Close');
  bar.appendChild(closeBtn);
  root.appendChild(bar);

  if (opts.url) {
    const frame = doc.createElement('iframe');
    frame.setAttribute('sandbox', WEB_PANEL_SANDBOX);
    frame.src = opts.url;
    root.appendChild(frame);
  } else {
    const msg = doc.createElement('div');
    msg.className = 'dwwp-msg';
    const p = doc.createElement('p');
    p.textContent = opts.message ?? 'Could not sign in from the game.';
    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'dwwp-open';
    open.textContent = 'Open in browser tab';
    open.addEventListener('click', () => { doc.defaultView?.open(opts.fallbackUrl, '_blank', 'noopener'); });
    msg.append(p, open);
    root.appendChild(msg);
  }

  // While the panel is open no keydown reaches the game (its text-focus gate only knows inputs, so a focused button would not
  // stop W or Space from moving the character); Esc also closes. Keyup is NOT swallowed: a key already held when the panel
  // opens had its keydown delivered, and swallowing its keyup would leave it stuck down. A swallowed keydown with a delivered
  // keyup is harmless. Esc pressed inside the cross-origin frame never reaches this page.
  // A key aimed at a text field (the chat input, any field in this page) is left alone: its own Enter/Esc handlers run after
  // this capture listener, and the game's text-focus gate already ignores those keys. So Esc in a field goes to the field.
  const onKey = (e: Event): void => {
    if (isKeyboardField(e.target as Element | null)) return;
    e.stopPropagation(); if ((e as KeyboardEvent).key === 'Escape') close();
  };
  function close(): void {
    doc.removeEventListener('keydown', onKey, true);
    root.remove();
    if (closeCurrent === close) closeCurrent = null;
  }
  closeBtn.addEventListener('click', close);
  doc.addEventListener('keydown', onKey, true);
  host.appendChild(root);
  closeCurrent = close;
  // Focus the panel so game keys stop driving the character. Esc pressed inside the cross-origin frame never reaches us (known limit): use Close.
  root.focus(); // the root, not Close: Space on a focused button would click it on keyup and close the panel (Close stays reachable by Tab)
  return { close };
}

/** Abilities: a large and a small four-point spark, the player's powers (owner 2026-12-02: the open book read as a pause icon). */
const SPARK_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false"><path fill="currentColor" d="M13 6C14 13.5 16 16 24 18C16 20 14 22.5 13 30C12 22.5 10 20 2 18C10 16 12 13.5 13 6Z"/><path fill="currentColor" d="M25 2C25.5 5.5 26.5 6.5 30 7C26.5 7.5 25.5 8.5 25 12C24.5 8.5 23.5 7.5 20 7C23.5 6.5 24.5 5.5 25 2Z"/></svg>';
const COIN_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="16" cy="16" r="12" fill="none" stroke="currentColor" stroke-width="2.5"/><path fill="currentColor" d="M14.8 8h2.4v2h2.3v2.4h-4.4a.9.9 0 0 0 0 1.8h2.2a3.3 3.3 0 0 1 0 6.6h-.4V23h-2.4v-2.2h-2.3v-2.4h4.4a.9.9 0 0 0 0-1.8h-2.2a3.3 3.3 0 0 1 0-6.6h.4z"/></svg>';

/** An HUD icon button (AutoPlayHud's `extraIcons`): the Abilities spark or the Market coin. */
export function createWebPageIcon(doc: Document, page: 'abilities' | 'market', onClick: () => void): HTMLButtonElement {
  const label = page === 'abilities' ? 'Abilities' : 'Market';
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = `dwap-icon dwap-${page}`;
  b.setAttribute('aria-label', label);
  b.title = label;
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = page === 'abilities' ? SPARK_SVG : COIN_SVG;
  b.appendChild(art);
  // The movement keys must not stay on a focused button (the HUD's rule).
  b.addEventListener('click', () => { onClick(); b.blur(); });
  return b;
}

/** What the failure variant says, by why the sign-in code could not be had (the panel's own copy). */
export const WEB_PAGE_FAILURE = {
  off: 'Signing in from the game is turned off on this server. You can open the page in a browser tab and sign in there.',
  unavailable: 'The website sign-in is not available right now. You can open the page in a browser tab and sign in there.',
  'too-quick': 'Too many sign-in requests. Wait a minute and try again, or open the page in a browser tab.',
  timeout: 'The server did not answer. Try again, or open the page in a browser tab and sign in there.',
  'send-failed': 'Could not reach the server. Try again, or open the page in a browser tab and sign in there.',
} as const;
