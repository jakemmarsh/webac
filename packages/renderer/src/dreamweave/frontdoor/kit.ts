/**
 * DreamWeave front door: the UI kit. Design tokens as CSS custom properties, the shared header, card, buttons,
 * text input, checkbox and the (i) tooltip, in plain DOM + one injected <style> (the way boot/BootNotice.ts does it).
 * The look is the owner-approved design (dw-frontdoor-design: Main, Creator1, CharacterSelect). Later steps build
 * the creator and character select on these pieces, so the class names (`dwfd-*`) and the helpers are the API.
 *
 * Fonts are self-hosted (fonts/*.woff2, SIL OFL, NOTICE.md): no request leaves for a third-party host.
 */
import { HEADER_COPY } from './copy.js';

export const KIT_STYLE_ID = 'dreamweave-front-door-style';
export const FRONT_DOOR_ROOT_ID = 'dreamweave-front-door';

const fontUrl = (file: string): string => new URL(`./fonts/${file}`, import.meta.url).href;

export function kitCss(): string {
  return `
@font-face{font-family:'Cinzel';font-style:normal;font-weight:600;font-display:swap;src:url('${fontUrl('cinzel-latin-600-normal.woff2')}') format('woff2')}
@font-face{font-family:'Cinzel';font-style:normal;font-weight:700;font-display:swap;src:url('${fontUrl('cinzel-latin-700-normal.woff2')}') format('woff2')}
@font-face{font-family:'Inter';font-style:normal;font-weight:100 900;font-display:swap;src:url('${fontUrl('inter-latin-wght-normal.woff2')}') format('woff2')}
#${FRONT_DOOR_ROOT_ID}{
  --dw-ground:#0a111f;--dw-surface:#101a2c;--dw-surface-2:#16233a;--dw-field:#0c1526;--dw-raised:#1d2c48;
  --dw-border:#24365a;--dw-border-strong:#33496f;--dw-border-tip:#3a5283;
  --dw-gold:#e3b660;--dw-gold-light:#f2cd7f;--dw-gold-pale:#ffe3a8;--dw-on-gold:#1a1408;
  --dw-text:#edf0f6;--dw-text-2:#c9d1e0;--dw-text-3:#b4bfd3;--dw-text-4:#a7b2c6;--dw-text-5:#8f9bb3;
  --dw-disabled-bg:#2a3550;--dw-disabled-text:#7d8aa5;
  --dw-ok:#6fcf97;--dw-ok-bg:#13301f;--dw-ok-border:#2f7a4d;--dw-ok-text:#c8f0d6;
  --dw-err-bg:#3a1418;--dw-err-border:#9a3a44;--dw-err-text:#ffd9dc;
  --dw-muted-dot:#5d6b86;--dw-bar-bg:#0c1526;--dw-bar-border:#1b2a45;
  --dw-font-display:Cinzel,'Trajan Pro',Georgia,serif;
  --dw-font-ui:Inter,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  --dw-gutter:clamp(16px,4vw,48px);
  position:fixed;inset:0;overflow-x:hidden;overflow-y:auto;
  background:radial-gradient(1200px 600px at 50% -10%,#16284a 0%,var(--dw-ground) 60%);background-color:var(--dw-ground);
  color:var(--dw-text);font-family:var(--dw-font-ui);font-size:16px;line-height:normal;text-align:left;
  -webkit-text-size-adjust:100%;
}
#${FRONT_DOOR_ROOT_ID}[data-view="character"]{background:radial-gradient(1000px 600px at 60% 0%,#142545 0%,var(--dw-ground) 60%);background-color:var(--dw-ground)}
#${FRONT_DOOR_ROOT_ID} a{color:var(--dw-gold-light);text-decoration:none}
#${FRONT_DOOR_ROOT_ID} a{transition:color .12s}
#${FRONT_DOOR_ROOT_ID} a:hover,#${FRONT_DOOR_ROOT_ID} a:focus-visible{color:var(--dw-gold-pale);text-decoration:underline;text-underline-offset:4px}
/* The engine's window-wide cursor (ui/GlobalCursor.ts) is "html * {cursor: ... !important}", which beats every plain cursor rule below,
   so the door's controls would show the DAT arrow. An id-scoped !important rule wins by specificity: a hand over anything clickable. */
html #${FRONT_DOOR_ROOT_ID} a[href],html #${FRONT_DOOR_ROOT_ID} button:not(:disabled):not([aria-disabled="true"]),html #${FRONT_DOOR_ROOT_ID} label,html #${FRONT_DOOR_ROOT_ID} [role="radio"]:not([aria-disabled="true"]),html #${FRONT_DOOR_ROOT_ID} input[type="checkbox"],html #${FRONT_DOOR_ROOT_ID} input[type="range"]{cursor:pointer!important}
html #${FRONT_DOOR_ROOT_ID} button:disabled{cursor:not-allowed!important}
html #${FRONT_DOOR_ROOT_ID} button.dwfd-tip-btn:not(:disabled),html #${FRONT_DOOR_ROOT_ID} button.dwfc-ib:not(:disabled){cursor:help!important}
.dwfd-navicon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px}
.dwfd-navicon:hover,.dwfd-navicon:focus-visible{background:rgba(227,182,96,.12);text-decoration:none!important}
.dwfd-navicon svg{display:block}
#${FRONT_DOOR_ROOT_ID} input:focus-visible,#${FRONT_DOOR_ROOT_ID} button:focus-visible,#${FRONT_DOOR_ROOT_ID} a:focus-visible{outline:2px solid var(--dw-gold-light);outline-offset:2px}
.dwfd-page{position:relative;min-height:100%;overflow:hidden}
.dwfd-waves{position:absolute;inset:0;width:100%;height:100%;opacity:.07;pointer-events:none}

/* header */
.dwfd-header{position:relative;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:20px var(--dw-gutter)}
.dwfd-header[data-variant="app"]{padding:14px clamp(16px,3vw,40px);border-bottom:1px solid var(--dw-bar-border);background:var(--dw-bar-bg)}
.dwfd-brand{display:flex;align-items:center;gap:12px}
.dwfd-wordmark{font-family:var(--dw-font-display);font-weight:700;font-size:22px;letter-spacing:.06em;color:var(--dw-gold-light)}
.dwfd-header[data-variant="app"] .dwfd-wordmark{font-size:20px}
.dwfd-nav{display:flex;flex-wrap:wrap;align-items:center;gap:20px;font-size:14px}
.dwfd-header[data-variant="app"] .dwfd-nav{margin-right:auto;margin-left:12px}
.dwfd-modal{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:rgba(5,9,18,.72);overflow-y:auto}
.dwfd-files-screen{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:16px;box-sizing:border-box;width:min(720px,100%);max-height:100%;overflow-y:auto;margin:auto;padding:24px;border-radius:16px;background:var(--dw-surface);border:1px solid var(--dw-border-strong);box-shadow:0 24px 64px rgba(0,0,0,.6)}
.dwfd-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;align-self:stretch}
.dwfd-modal-h{margin:0;font-size:30px}
.dwfd-modal-x{flex:none;width:36px;height:36px;border-radius:10px;border:1px solid var(--dw-border-strong);background:transparent;color:var(--dw-text-2);font:inherit;font-size:15px;font-weight:700;line-height:1;cursor:pointer;padding:0}
.dwfd-modal-x:hover{border-color:var(--dw-gold);color:var(--dw-gold-pale)}
.dwfd-files-screen>.dwfd-files{align-self:stretch}
.dwfd-own-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px}
.dwfd-header-right{display:flex;flex-wrap:wrap;align-items:center;gap:16px;font-size:14px}
.dwfd-chip{display:flex;align-items:center;gap:10px;padding:8px 14px;border-radius:999px;background:var(--dw-surface-2);border:1px solid var(--dw-border)}
.dwfd-chip-label{color:var(--dw-text-3)}
.dwfd-chip-bar{width:120px;height:6px;border-radius:999px;background:var(--dw-border);overflow:hidden}
.dwfd-chip-fill{height:100%;background:var(--dw-gold)}
.dwfd-chip-pct{font-weight:600}
.dwfd-chip-eta{color:var(--dw-text-5)}
.dwfd-ready-chip{display:inline-flex;align-items:center;gap:6px;color:var(--dw-ok-text)}
.dwfd-signed{color:var(--dw-text-3)}
.dwfd-signed strong{color:var(--dw-text)}
.dwfd-linkbtn,.dwfd-filesbtn{border:0;background:transparent;padding:0;font:inherit;color:var(--dw-gold-light);cursor:pointer}
.dwfd-linkbtn:hover,.dwfd-filesbtn:hover{color:var(--dw-gold-pale)}

/* page */
.dwfd-main{position:relative;max-width:1120px;margin:0 auto;padding:24px var(--dw-gutter) 64px}
.dwfd-h1{margin:0 0 12px;font-family:var(--dw-font-display);font-weight:600;font-size:clamp(32px,4.5vw,48px);line-height:1.1;letter-spacing:.02em}
.dwfd-lead{margin:0 0 32px;max-width:640px;font-size:17px;line-height:1.6;color:var(--dw-text-3)}
.dwfd-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:24px;align-items:start}
.dwfd-fine{margin:32px 0 0;font-size:13px;color:var(--dw-text-5);line-height:1.6}

/* card */
.dwfd-card{background:var(--dw-surface);border:1px solid var(--dw-border);border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.35)}
.dwfd-card-head{display:flex;align-items:center;gap:12px;margin-bottom:18px}
.dwfd-step{display:inline-flex;flex:none;width:30px;height:30px;border-radius:50%;background:var(--dw-gold);color:var(--dw-on-gold);font-weight:700;align-items:center;justify-content:center;font-size:15px}
.dwfd-card-title{margin:0;font-size:20px;font-weight:600}
.dwfd-stack{display:flex;flex-direction:column}
.dwfd-hint{display:flex;flex-direction:column;gap:10px;background:var(--dw-surface-2);border-radius:12px;padding:14px 16px;margin-bottom:22px;font-size:14px;line-height:1.5;color:var(--dw-text-2)}
.dwfd-hint-row{display:flex;gap:10px}
.dwfd-hint-row svg{flex:none;margin-top:2px}
.dwfd-hint strong{color:var(--dw-text)}
.dwfd-option{border:1px solid var(--dw-border);border-radius:12px;padding:18px}
.dwfd-option[data-primary="1"]{border-color:var(--dw-border-tip);background:var(--dw-surface-2)}
.dwfd-reconnect{border:1px solid var(--dw-border-tip);background:var(--dw-surface-2);border-radius:12px;padding:18px}
.dwfd-reconnect h3{margin:0;font-size:17px;font-weight:600}
.dwfd-reconnect p{margin:8px 0 14px;font-size:14px;line-height:1.55;color:var(--dw-text-3)}
.dwfd-move{display:flex;flex-direction:column;align-items:flex-start;gap:10px;border:1px solid var(--dw-border-tip);background:var(--dw-surface-2);border-radius:12px;padding:18px}
.dwfd-move[hidden],.dwfd-move [hidden]{display:none}
.dwfd-move h3{margin:0;font-size:17px;font-weight:600}
.dwfd-move p{margin:0;font-size:14px;line-height:1.55;color:var(--dw-text-3)}
.dwfd-option-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dwfd-option h3{margin:0;font-size:17px;font-weight:600}
.dwfd-badge{font-size:13px;color:var(--dw-gold-light);font-weight:600}
.dwfd-option p{margin:8px 0 14px;font-size:14px;line-height:1.55;color:var(--dw-text-3)}

/* form */
.dwfd-field{display:flex;flex-direction:column;gap:6px}
.dwfd-label{font-size:14px;font-weight:600}
.dwfd-input{height:48px;border-radius:10px;border:1px solid var(--dw-border-strong);background:var(--dw-field);color:var(--dw-text);padding:0 14px;font:inherit;font-size:16px}
.dwfd-input::placeholder{color:#6f7d98}
.dwfd-input-wrap{position:relative}
.dwfd-input-wrap .dwfd-input{width:100%;box-sizing:border-box;padding:0 64px 0 14px}
.dwfd-input-toggle{position:absolute;right:6px;top:6px;height:36px;padding:0 10px;border:0;border-radius:8px;background:var(--dw-raised);color:var(--dw-text-2);font:inherit;font-size:13px;cursor:pointer}
.dwfd-check{display:flex;align-items:center;gap:10px;font-size:14px;color:var(--dw-text-2);cursor:pointer}
.dwfd-check-row{display:flex;align-items:center;gap:10px}
.dwfd-check[data-top="1"]{align-items:flex-start}
.dwfd-check input{width:18px;height:18px;margin:0;accent-color:var(--dw-gold);flex:none}
.dwfd-check[data-top="1"] input{margin-top:1px}

/* buttons */
.dwfd-btn{height:44px;padding:0 18px;border-radius:10px;border:0;font:inherit;font-weight:700;font-size:15px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.dwfd-btn-primary{background:var(--dw-gold);color:var(--dw-on-gold)}
.dwfd-btn-primary:hover:not(:disabled){background:var(--dw-gold-light)}
.dwfd-btn-primary:disabled{background:var(--dw-disabled-bg);color:var(--dw-disabled-text);cursor:not-allowed}
.dwfd-btn[data-busy="1"]{gap:10px}
.dwfd-btn-spin{width:16px;height:16px;border-radius:50%;border:2.5px solid currentColor;border-top-color:transparent;box-sizing:border-box;flex:none;animation:dwfd-spin .8s linear infinite}
@keyframes dwfd-spin{to{transform:rotate(360deg)}}
.dwfd-btn-lg{height:52px;border-radius:12px;font-size:17px;width:100%;margin-top:4px}
.dwfd-btn-secondary{border:1px solid var(--dw-gold);background:transparent;color:var(--dw-gold-light);font-weight:600}
.dwfd-btn-secondary:hover{background:rgba(227,182,96,.1)}
.dwfd-btn-ghost{height:40px;padding:0 14px;border:1px solid var(--dw-border-strong);background:transparent;color:var(--dw-text-2);font-weight:400;font-size:14px;align-self:flex-start}
.dwfd-btn-ghost:hover{border-color:var(--dw-border-tip)}

/* messages */
.dwfd-msg{margin:0;padding:12px 14px;border-radius:10px;font-size:14px;line-height:1.5}
.dwfd-msg[data-kind="ok"]{background:var(--dw-ok-bg);border:1px solid var(--dw-ok-border);color:var(--dw-ok-text)}
.dwfd-msg[data-kind="error"]{background:var(--dw-err-bg);border:1px solid var(--dw-err-border);color:var(--dw-err-text)}
.dwfd-msg[data-kind="info"]{background:var(--dw-surface-2);color:var(--dw-text-2)}
.dwfd-note{margin:0;font-size:13px;line-height:1.5;color:var(--dw-text-5)}

/* progress */
.dwfd-pct{font-size:28px;font-weight:700}
.dwfd-progress-top{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.dwfd-progress-detail{font-size:14px;color:var(--dw-text-3)}
.dwfd-bar{height:10px;border-radius:999px;background:var(--dw-raised);overflow:hidden}
.dwfd-bar-fill{height:100%;background:var(--dw-gold);border-radius:999px}
.dwfd-rows{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px;font-size:14px}
.dwfd-row{display:flex;gap:10px;align-items:center}
.dwfd-row-state{margin-left:auto;color:var(--dw-text-5)}
.dwfd-ready{display:flex;gap:14px;align-items:center;padding:18px;border-radius:12px;background:var(--dw-ok-bg);border:1px solid var(--dw-ok-border)}
.dwfd-ready-title{font-weight:600;font-size:17px}
.dwfd-ready-body{font-size:14px;color:var(--dw-ok-text);margin-top:2px}

/* the (i) tooltip: opens on hover, keyboard focus and tap (data-open is set by tip() below) */
.dwfd-tip{position:relative;display:inline-flex}
.dwfd-tip-btn{width:24px;height:24px;border-radius:50%;border:1px solid var(--dw-border-tip);background:transparent;color:var(--dw-text-4);font:inherit;font-size:13px;cursor:help;padding:0}
.dwfd-tip[data-size="sm"] .dwfd-tip-btn{width:22px;height:22px;font-size:12px}
.dwfd-tipbox{visibility:hidden;opacity:0;position:absolute;left:50%;bottom:calc(100% + 10px);transform:translateX(-50%);width:270px;max-width:calc(100vw - 32px);background:var(--dw-raised);color:var(--dw-text);border:1px solid var(--dw-border-tip);border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.5;font-weight:400;letter-spacing:0;text-transform:none;box-shadow:0 12px 32px rgba(0,0,0,.45);transition:opacity .15s;z-index:5;text-align:left}
.dwfd-tip[data-side="right"] .dwfd-tipbox{left:auto;right:-8px;transform:none}
.dwfd-tip[data-side="left"] .dwfd-tipbox{left:-8px;transform:none}
.dwfd-tip[data-below] .dwfd-tipbox{bottom:auto;top:calc(100% + 10px)}
.dwfd-tip[data-open] .dwfd-tipbox{visibility:visible;opacity:1}

@media (max-width:480px){
  .dwfd-card{padding:20px}
  .dwfd-chip-bar{width:80px}
}
@media (prefers-reduced-motion:reduce){.dwfd-tipbox{transition:none}.dwfd-btn-spin{animation:none;border-top-color:currentColor;border-right-color:transparent}}
`;
}

export function installKit(doc: Document): void {
  if (doc.getElementById(KIT_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = KIT_STYLE_ID;
  style.textContent = kitCss();
  (doc.head ?? doc.body).appendChild(style);
}

// -- element helpers -------------------------------------------------------

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document, tag: K, cls?: string, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

/** Static, trusted SVG markup only (the kit's own icons). */
function svg(doc: Document, markup: string): Element {
  const t = doc.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstElementChild as Element;
}

const SVG_OPEN = 'aria-hidden="true" fill="none" xmlns="http://www.w3.org/2000/svg"';
export const ICONS = {
  /** The DreamWeave mark (dreamweave-wiki assets/branding/mark.svg, the woven portal), inlined with its gradients. */
  logo: (d: Document, size = 34) => svg(d, `<svg ${SVG_OPEN} width="${size}" height="${size}" viewBox="0 0 64 64"><defs><linearGradient id="dwfd-mark-g" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#6d5bd0"/><stop offset="1" stop-color="#37d0c4"/></linearGradient><radialGradient id="dwfd-mark-c" cx="32" cy="32" r="9" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f4e6b8"/><stop offset="1" stop-color="#d9b45b"/></radialGradient></defs><g fill="none" stroke="url(#dwfd-mark-g)" stroke-width="3" stroke-linejoin="round"><rect x="14" y="14" width="36" height="36" rx="6" transform="rotate(45 32 32)"/><rect x="21" y="21" width="22" height="22" rx="4" transform="rotate(45 32 32)"/></g><g stroke="url(#dwfd-mark-g)" stroke-width="2.4" stroke-linecap="round" opacity="0.9"><line x1="32" y1="6" x2="32" y2="58"/><line x1="6" y1="32" x2="58" y2="32"/></g><circle cx="32" cy="32" r="5.5" fill="url(#dwfd-mark-c)"/></svg>`),
  plus: (d: Document) => svg(d, `<svg ${SVG_OPEN} width="18" height="18" viewBox="0 0 24 24" stroke="#f2cd7f" stroke-width="2"><path d="M12 5v14M5 12h14"></path></svg>`),
  signIn: (d: Document) => svg(d, `<svg ${SVG_OPEN} width="18" height="18" viewBox="0 0 24 24" stroke="#f2cd7f" stroke-width="2"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path><path d="M10 17l5-5-5-5M15 12H3"></path></svg>`),
  check: (d: Document, size = 18, width = 2.5) => svg(d, `<svg ${SVG_OPEN} width="${size}" height="${size}" viewBox="0 0 24 24" stroke="#6fcf97" stroke-width="${width}"><path d="M5 12l5 5L19 7"></path></svg>`),
  spinner: (d: Document) => svg(d, `<svg ${SVG_OPEN} width="18" height="18" viewBox="0 0 24 24" stroke="#f2cd7f" stroke-width="2.5"><circle cx="12" cy="12" r="8" stroke-dasharray="30 20"></circle></svg>`),
  pending: (d: Document) => svg(d, `<svg ${SVG_OPEN} width="18" height="18" viewBox="0 0 24 24" stroke="#5d6b86" stroke-width="2"><circle cx="12" cy="12" r="8"></circle></svg>`),
  warn: (d: Document) => svg(d, `<svg ${SVG_OPEN} width="18" height="18" viewBox="0 0 24 24" stroke="#ffd9dc" stroke-width="2.5"><path d="M12 4l9 16H3z"></path><path d="M12 10v4M12 17.5v.5"></path></svg>`),
  /** The Discord mark (Simple Icons, CC0), painted with currentColor so the header's link colours apply. */
  discord: (d: Document, size = 20) => svg(d, `<svg ${SVG_OPEN} width="${size}" height="${size}" viewBox="0 0 24 24"><path fill="currentColor" d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>`),
  waves: (d: Document) => svg(d, `<svg ${SVG_OPEN} class="dwfd-waves" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice"><g stroke="#e3b660" stroke-width="1.5"><path d="M-50 640 C 250 520, 450 760, 720 640 S 1190 520, 1490 640"></path><path d="M-50 680 C 250 800, 450 560, 720 680 S 1190 800, 1490 680"></path><path d="M-50 720 C 250 600, 450 840, 720 720 S 1190 600, 1490 720"></path><path d="M-50 760 C 250 880, 450 640, 720 760 S 1190 880, 1490 760"></path></g></svg>`),
};

// -- kit parts -------------------------------------------------------------

export interface ButtonOptions {
  kind?: 'primary' | 'secondary' | 'ghost';
  large?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}
export function button(doc: Document, label: string, o: ButtonOptions = {}): HTMLButtonElement {
  const b = h(doc, 'button', `dwfd-btn dwfd-btn-${o.kind ?? 'primary'}${o.large ? ' dwfd-btn-lg' : ''}`, label);
  b.type = 'button';
  b.disabled = !!o.disabled;
  if (o.onClick) b.addEventListener('click', () => { if (!b.disabled) o.onClick!(); });
  return b;
}

export interface TextInput { wrap: HTMLElement; input: HTMLInputElement; toggle: HTMLButtonElement | null }
/** A labelled text input; `toggle` adds the Show/Hide button of a password field (labels from the caller). */
export function textField(doc: Document, o: {
  id: string; label: string; type?: 'text' | 'password'; autocomplete: string; placeholder?: string; value?: string;
  showLabel?: string; hideLabel?: string; showAria?: string; onInput?: (v: string) => void;
}): TextInput {
  const field = h(doc, 'div', 'dwfd-field');
  const label = h(doc, 'label', 'dwfd-label', o.label);
  label.htmlFor = o.id;
  const input = h(doc, 'input', 'dwfd-input');
  input.id = o.id;
  input.type = o.type ?? 'text';
  input.setAttribute('autocomplete', o.autocomplete);
  if (o.placeholder) input.placeholder = o.placeholder;
  input.value = o.value ?? '';
  input.addEventListener('input', () => o.onInput?.(input.value));
  let toggle: HTMLButtonElement | null = null;
  if (o.showLabel !== undefined && o.hideLabel !== undefined) {
    const wrap = h(doc, 'div', 'dwfd-input-wrap');
    toggle = h(doc, 'button', 'dwfd-input-toggle', o.showLabel);
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', o.id);
    toggle.setAttribute('aria-pressed', 'false');
    if (o.showAria) toggle.setAttribute('aria-label', o.showAria); // fixed: aria-pressed carries the on/off state
    toggle.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle!.textContent = show ? o.hideLabel! : o.showLabel!;
      toggle!.setAttribute('aria-pressed', String(show));
    });
    wrap.append(input, toggle);
    field.append(label, wrap);
  } else {
    field.append(label, input);
  }
  return { wrap: field, input, toggle };
}

export interface Checkbox { label: HTMLLabelElement; input: HTMLInputElement }
export function checkbox(doc: Document, text: string, o: { checked?: boolean; topAligned?: boolean; onChange?: (checked: boolean) => void } = {}, ...extra: Child[]): Checkbox {
  const label = h(doc, 'label', 'dwfd-check');
  if (o.topAligned) label.dataset.top = '1';
  const input = h(doc, 'input');
  input.type = 'checkbox';
  input.checked = !!o.checked;
  input.addEventListener('change', () => o.onChange?.(input.checked));
  label.append(input, h(doc, 'span', '', text));
  for (const x of extra) if (x) label.append(x);
  return { label, input };
}

let tipSeq = 0;
export interface TipHandle { root: HTMLElement; button: HTMLButtonElement; box: HTMLElement; isOpen(): boolean; close(): void; /** Remove the page-level listener (call when the view goes away). */ dispose(): void }
/**
 * The (i) tooltip. Opens on hover, on keyboard focus and on tap/click; Escape or a click elsewhere closes it.
 * A tap (which on touch browsers may not focus the button) pins it open until the next tap, Escape or outside tap.
 * The box is `role="tooltip"` and the button `aria-describedby` it, so a screen reader reads it with the button.
 */
export function tip(doc: Document, text: string | Node, label: string, o: { side?: 'center' | 'left' | 'right'; small?: boolean; below?: boolean } = {}): TipHandle {
  const id = `dwfd-tip-${++tipSeq}`;
  const root = h(doc, 'span', 'dwfd-tip');
  if (o.side && o.side !== 'center') root.dataset.side = o.side;
  if (o.small) root.dataset.size = 'sm';
  if (o.below) root.dataset.below = '';
  const btn = h(doc, 'button', 'dwfd-tip-btn', 'i');
  btn.type = 'button';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-describedby', id);
  btn.setAttribute('aria-expanded', 'false');
  const box = h(doc, 'span', 'dwfd-tipbox', text);
  box.id = id;
  box.setAttribute('role', 'tooltip');
  root.append(btn, box);

  let hover = false, focus = false, pinned = false;
  const sync = (): void => {
    const open = hover || focus || pinned;
    if (open) root.setAttribute('data-open', ''); else root.removeAttribute('data-open');
    btn.setAttribute('aria-expanded', String(open));
  };
  const close = (): void => { hover = focus = pinned = false; sync(); };
  root.addEventListener('mouseenter', () => { hover = true; sync(); });
  root.addEventListener('mouseleave', () => { hover = false; sync(); });
  btn.addEventListener('focus', () => { focus = true; sync(); });
  btn.addEventListener('blur', () => { focus = false; pinned = false; sync(); });
  btn.addEventListener('click', (e) => { e.preventDefault(); pinned = !pinned; if (!pinned) hover = false; sync(); });
  btn.addEventListener('keydown', (e) => { if (e.key === 'Escape') { close(); } });
  const outside = (e: Event): void => { if (!root.contains(e.target as Node)) close(); };
  doc.addEventListener('pointerdown', outside);
  return { root, button: btn, box, isOpen: () => root.hasAttribute('data-open'), close, dispose: () => doc.removeEventListener('pointerdown', outside) };
}

export interface CardParts { section: HTMLElement; body: HTMLElement }
/** A numbered card with a heading and its (i) tooltip, as on the Start screen. */
export function card(doc: Document, o: { step: string; headingId: string; heading: string; tip: TipHandle }): CardParts {
  const section = h(doc, 'section', 'dwfd-card');
  section.setAttribute('aria-labelledby', o.headingId);
  const title = h(doc, 'h2', 'dwfd-card-title', o.heading);
  title.id = o.headingId;
  section.append(h(doc, 'div', 'dwfd-card-head', h(doc, 'span', 'dwfd-step', o.step), title, o.tip.root));
  const body = h(doc, 'div', 'dwfd-card-body');
  section.append(body);
  return { section, body };
}

export function message(doc: Document, kind: 'ok' | 'error' | 'info', ...children: Child[]): HTMLElement {
  const p = h(doc, 'p', 'dwfd-msg', ...children);
  p.dataset.kind = kind;
  p.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  return p;
}

export function progressBar(doc: Document, pct: number, label: string, cls = 'dwfd-bar', fillCls = 'dwfd-bar-fill'): HTMLElement {
  const bar = h(doc, 'div', cls);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuenow', String(pct));
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-label', label);
  const fill = h(doc, 'div', fillCls);
  fill.style.width = `${pct}%`;
  bar.append(fill);
  return bar;
}

/** The busy treatment for a button: a CSS-only spinner before the label (a static ring under reduced motion) and aria-busy. */
export function setButtonBusy(b: HTMLElement, busy: boolean): void {
  b.setAttribute('aria-busy', String(busy));
  const spin = b.querySelector(':scope > .dwfd-btn-spin');
  if (busy) {
    b.dataset.busy = '1';
    if (!spin) { const e = b.ownerDocument.createElement('span'); e.className = 'dwfd-btn-spin'; e.setAttribute('aria-hidden', 'true'); b.prepend(e); }
  } else {
    delete b.dataset.busy;
    spin?.remove();
  }
}

// -- the header ------------------------------------------------------------

export interface HeaderModel {
  variant: 'start' | 'app';
  /** App variant: the files chip and the signed-in slot. */
  files?: { kind: 'downloading'; pct: number; etaText: string | null } | { kind: 'ready' } | { kind: 'idle' };
  signedIn?: { account: string; onSignOut(): void } | null;
  /** App variant, signed in: the "Game files" entry; `open` = the game-files screen is showing. */
  filesEntry?: { open: boolean; onToggle(): void } | null;
}

/** The header's links (new tab: a same-tab click would unload the page and kill a running download). */
function navLinks(doc: Document, pairs: ReadonlyArray<readonly [string, string, ((d: Document) => Element)?]>): HTMLElement {
  const nav = h(doc, 'nav', 'dwfd-nav');
  nav.setAttribute('aria-label', HEADER_COPY.navLabel);
  for (const [text, href, icon] of pairs) {
    // An icon link keeps its word as the accessible name and tooltip.
    const a = icon ? h(doc, 'a', 'dwfd-navicon', icon(doc)) : h(doc, 'a', '', text);
    if (icon) { a.setAttribute('aria-label', text); a.title = text; }
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    nav.append(a);
  }
  return nav;
}

/** A rendered header and `patch`, which updates it in place from a new model of the SAME structure (see headerShape). */
export interface HeaderHandle { el: HTMLElement; patch(m: HeaderModel): void }

/** What forces a rebuild: everything but the progress numbers and whether the Game files screen is open. */
export function headerShape(m: HeaderModel): string {
  return JSON.stringify([m.variant, m.files?.kind ?? null, m.files?.kind === 'downloading' ? m.files.etaText !== null : null, m.signedIn?.account ?? null, !!m.filesEntry]);
}

export function createHeader(doc: Document, m: HeaderModel): HeaderHandle {
  const el = h(doc, 'header', 'dwfd-header');
  el.dataset.variant = m.variant;
  el.append(h(doc, 'div', 'dwfd-brand', ICONS.logo(doc, m.variant === 'app' ? 30 : 34), h(doc, 'span', 'dwfd-wordmark', HEADER_COPY.wordmark)));
  if (m.variant === 'start') {
    el.append(navLinks(doc, [[HEADER_COPY.website, HEADER_COPY.websiteHref], [HEADER_COPY.discord, HEADER_COPY.discordHref, (d) => ICONS.discord(d)], [HEADER_COPY.source, HEADER_COPY.sourceHref]]));
    return { el, patch: () => undefined };
  }
  el.append(navLinks(doc, [[HEADER_COPY.website, HEADER_COPY.websiteHref], [HEADER_COPY.discord, HEADER_COPY.discordHref, (d) => ICONS.discord(d)]]));
  const right = h(doc, 'div', 'dwfd-header-right');
  let patchFiles: (m: HeaderModel) => void = () => undefined;
  let patchEntry: (m: HeaderModel) => void = () => undefined;
  if (m.files?.kind === 'downloading') {
    // Only the status: the "Game files" word is the button beside it.
    const bar = progressBar(doc, m.files.pct, HEADER_COPY.filesChip, 'dwfd-chip-bar', 'dwfd-chip-fill');
    const fillEl = bar.firstElementChild as HTMLElement;
    const pct = h(doc, 'span', 'dwfd-chip-pct', `${m.files.pct}%`);
    const eta = m.files.etaText !== null ? h(doc, 'span', 'dwfd-chip-eta', `\u00b7 ${m.files.etaText}`) : null;
    right.append(h(doc, 'div', 'dwfd-chip', bar, pct, eta));
    patchFiles = (n) => {
      if (n.files?.kind !== 'downloading') return;
      pct.textContent = `${n.files.pct}%`;
      bar.setAttribute('aria-valuenow', String(n.files.pct));
      fillEl.style.width = `${n.files.pct}%`;
      if (eta && n.files.etaText !== null) eta.textContent = `\u00b7 ${n.files.etaText}`;
    };
  } else if (m.files?.kind === 'ready') {
    right.append(h(doc, 'span', 'dwfd-ready-chip', ICONS.check(doc, 16, 3), HEADER_COPY.filesReadyChip));
  }
  if (m.filesEntry) {
    const b = h(doc, 'button', 'dwfd-filesbtn', HEADER_COPY.manageFiles);
    b.type = 'button';
    b.setAttribute('aria-label', HEADER_COPY.manageFilesLabel);
    b.dataset.role = 'files-entry';
    // Read through `entry`, so a patch that swaps the callbacks is honoured.
    let entry = m.filesEntry;
    b.setAttribute('aria-pressed', String(entry.open));
    b.addEventListener('click', () => entry.onToggle());
    right.append(b);
    patchEntry = (n) => { if (n.filesEntry) { entry = n.filesEntry; b.setAttribute('aria-pressed', String(entry.open)); } };
  }
  if (m.signedIn) {
    const out = h(doc, 'button', 'dwfd-linkbtn', HEADER_COPY.signOut);
    out.type = 'button';
    out.addEventListener('click', () => m.signedIn!.onSignOut());
    right.append(h(doc, 'span', 'dwfd-signed', `${HEADER_COPY.signedInAs} `, h(doc, 'strong', '', m.signedIn.account)), out);
  }
  el.append(right);
  return { el, patch: (n) => { patchFiles(n); patchEntry(n); } };
}

export function header(doc: Document, m: HeaderModel): HTMLElement { return createHeader(doc, m).el; }
