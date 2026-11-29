/**
 * DreamWeave F5: the small dismissible "keep your account" banner for the launcher and character select.
 * Shown iff the account is not claimed. "Later" hides it for this page load only (nothing is stored);
 * "I've saved it" on the claim screen marks the account claimed, which hides it for good (the caller stops
 * calling show()). Never blocks anything: a thin bar, pointer events only on its own buttons.
 */
import { zLayer, ZLayer } from '../../ui/ZIndexRegistry.js';
import { RETURN_COPY } from './copy.js';

export const CLAIM_BANNER_ID = 'dreamweave-claim-banner';

export interface ClaimBannerDeps { doc?: Document; onOpen: () => void }
export interface ClaimBannerHandle { show(): void; hide(): void; dismiss(): void; readonly visible: boolean; readonly dismissed: boolean }

export function createClaimBanner(deps: ClaimBannerDeps): ClaimBannerHandle {
  const docOf = (): Document => deps.doc ?? document; // lazy: a controller may exist before any DOM does
  let el: HTMLElement | null = null;
  let dismissed = false;
  let watcher: MutationObserver | null = null;
  const build = (): HTMLElement => {
    const doc = docOf();
    const root = doc.createElement('div');
    root.id = CLAIM_BANNER_ID;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', RETURN_COPY.bannerAria);
    Object.assign(root.style, {
      position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: zLayer(ZLayer.PANEL_MAX), boxSizing: 'border-box', pointerEvents: 'none',
      display: 'flex', justifyContent: 'center', padding: '8px 16px',
    });
    const bar = doc.createElement('div');
    Object.assign(bar.style, {
      pointerEvents: 'auto', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', maxWidth: '720px',
      background: 'rgba(20,16,10,0.92)', color: '#f2e6c8', border: '1px solid #8a7440', padding: '6px 12px', font: '14px/1.3 sans-serif',
    });
    const text = doc.createElement('span');
    text.textContent = RETURN_COPY.bannerText;
    const mk = (label: string, cls: string, fn: () => void): HTMLButtonElement => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = label;
      Object.assign(b.style, { font: 'inherit', cursor: 'pointer', padding: '2px 10px' });
      b.addEventListener('click', fn);
      return b;
    };
    bar.append(text, mk(RETURN_COPY.bannerSave, 'claim-banner-save', () => deps.onOpen()), mk(RETURN_COPY.bannerLater, 'claim-banner-later', () => handle.dismiss()));
    root.appendChild(bar);
    return root;
  };
  const handle: ClaimBannerHandle = {
    show() {
      if (dismissed || el) return;
      el = build();
      const doc = docOf();
      (doc.body ?? doc.documentElement).appendChild(el);
      // Above the HUD and panels (PANEL_MAX), below every boot notice (BOOT_NOTICE), and not reachable while one is open.
      const sync = (): void => {
        const noticeUp = doc.querySelector('.boot-notice') !== null;
        if (el) { el.style.display = noticeUp ? 'none' : 'flex'; el.inert = noticeUp; }
      };
      sync();
      const MO = (doc.defaultView as (Window & { MutationObserver?: typeof MutationObserver }) | null)?.MutationObserver ?? globalThis.MutationObserver;
      if (MO) { watcher = new MO(sync); watcher.observe(doc.body ?? doc.documentElement, { childList: true }); }
    },
    hide() { watcher?.disconnect(); watcher = null; el?.remove(); el = null; },
    dismiss() { dismissed = true; handle.hide(); },
    get visible() { return el !== null; },
    get dismissed() { return dismissed; },
  };
  return handle;
}
