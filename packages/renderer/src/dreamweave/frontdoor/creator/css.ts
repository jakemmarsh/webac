/**
 * The creator's styles (Creator1.dc.html, translated 1:1 to classes). Installed once by the creator view, on top of
 * the kit's tokens; the kit's own stylesheet is untouched. The fit rules key off `data-fit` on the front door root,
 * which the view sets from `creatorFitMode` / `creatorFitCompact` (fit.ts), not off media queries, so the logic is one tested function.
 */
import { FRONT_DOOR_ROOT_ID } from '../kit.js';
import { FIT_FLOOR, FIT_FLOOR_COMPACT } from './fit.js';

export const CREATOR_STYLE_ID = 'dreamweave-front-door-creator-style';
const R = `#${FRONT_DOOR_ROOT_ID}[data-view="creator"]`;

export function creatorCss(): string {
  return `
${R}{background:#0a111f}
${R} .dwfd-waves{display:none}
${R} .dwfd-main{max-width:1600px;padding:16px clamp(16px,3vw,40px) 40px}
/* Fit: the page is at least the window's height and the three columns fill it; the grid never gets shorter than
   FIT_FLOOR (the tallest Look tab), so switching tabs never changes its height and no Look section is cut off. A window
   shorter than that scrolls the whole page instead of squeezing the columns. */
${R}[data-fit="fit"]{overflow-x:hidden;overflow-y:auto}
${R}[data-fit="fit"] .dwfd-page{min-height:100%;display:flex;flex-direction:column}
${R}[data-fit="fit"] .dwfd-page>div{flex:none}
${R}[data-fit="fit"] .dwfd-main{flex:1 0 auto;display:flex;flex-direction:column;width:100%;box-sizing:border-box;padding-bottom:20px}

.dwfc{display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start}
.dwfc-col{min-width:0;box-sizing:border-box}
.dwfc-panel{background:var(--dw-surface);border:1px solid var(--dw-border);border-radius:16px;padding:20px;display:flex;flex-direction:column;gap:18px}
.dwfc-look{flex:1 1 300px}
.dwfc-mid{flex:1.15 1 340px;display:flex;flex-direction:column;gap:12px}
.dwfc-play{flex:1.1 1 360px}
${R}[data-fit="fit"] .dwfc-root{display:flex;flex-direction:column}
${R}[data-fit="fit"] .dwfc{flex:1 0 auto;min-height:${FIT_FLOOR}px;align-items:stretch;flex-wrap:nowrap}
${R}[data-compact="1"] .dwfc{min-height:${FIT_FLOOR_COMPACT}px}
${R}[data-fit="fit"] .dwfc-col{min-height:0}
/* Stacked, the page scrolls anyway: the Look column keeps its natural per-tab height (no tab sizers). */
${R}:not([data-fit="fit"]) .dwfc-looksizers{display:none}
${R}[data-fit="fit"] .dwfc-look,${R}[data-fit="fit"] .dwfc-play{overflow-y:auto;overflow-x:hidden}
/* The play column scrolls as a last resort, so its tips and blurbs open downward (overflow would clip them upward). */
${R}[data-fit="fit"] .dwfc-play .dwfd-tipbox,${R}[data-fit="fit"] .dwfc-play .dwfc-blurb-box{bottom:auto;top:calc(100% + 10px)}
${R}[data-compact="1"] .dwfc-panel{padding:14px;gap:10px}
${R}[data-compact="1"] .dwfc-head{margin-bottom:6px}
${R}[data-compact="1"] .dwfc-chip{height:34px;font-size:13px}
${R}[data-compact="1"] .dwfc-play .dwfc-blurb .dwfc-chip{height:38px;padding:3px 4px}
${R}[data-compact="1"] .dwfc-chips[data-cols="3"]{gap:6px}
${R}[data-compact="1"] .dwfc-attrs{gap:0}
${R}[data-compact="1"] .dwfc-attr{grid-template-columns:22px 96px minmax(0,1fr) 32px}
${R}[data-compact="1"] .dwfc-attr input[type=range]{height:18px;margin:0}
${R}[data-compact="1"] .dwfc-skillhead{margin-bottom:6px}
${R}[data-compact="1"] .dwfc-rows{gap:10px}
${R}[data-compact="1"] .dwfc-row{gap:6px}
${R}[data-compact="1"] .dwfc-create{min-height:48px}
${R}[data-compact="1"] .dwfc-name-input{height:40px}
${R}[data-compact="1"] .dwfc-reroll{width:40px;height:40px}
${R}[data-compact="1"] .dwfc-mid{gap:8px}
${R}[data-fit="fit"] .dwfc-doll{flex:1 1 0;min-height:0}
${R}[data-fit="fit"] .dwfc-skills{flex:1 1 0;min-height:110px;display:flex;flex-direction:column}
${R}[data-fit="fit"] .dwfc-skillwrap{flex:1 1 0;min-height:0}
/* The skill list takes the space left in its column and never sizes the grid (absolute: no intrinsic height). */
${R}[data-fit="fit"] .dwfc-list{max-height:none;position:absolute;inset:0}

.dwfc-look,.dwfc-play,.dwfc-list{scrollbar-width:thin;scrollbar-color:var(--dw-border-strong) transparent}
.dwfc-h2{margin:0;font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--dw-gold-light)}
.dwfc-h3{margin:0;font-size:15px;font-weight:600}
.dwfc-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}
.dwfc-head-split{justify-content:space-between;margin-bottom:8px}
.dwfc-head-split .dwfc-head-l{display:flex;align-items:center;gap:8px}
.dwfc-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dwfc-quiet{height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--dw-border-strong);background:transparent;color:var(--dw-text-2);font:inherit;font-size:13px;cursor:pointer}
.dwfc-quiet:hover:not(:disabled){border-color:var(--dw-gold)}
.dwfc-quiet:disabled{opacity:.4;cursor:default}
.dwfc-chips{display:grid;gap:8px}
.dwfc-chips[data-cols="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}
.dwfc-chips[data-cols="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}
.dwfc-chips[data-cols="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}
.dwfc-chip{height:42px;border-radius:10px;font:inherit;font-size:14px;cursor:pointer;border:1px solid #2b3f63;background:var(--dw-surface-2);color:var(--dw-text-2);padding:0 4px}
.dwfc-chip[aria-pressed="true"]{border-color:var(--dw-gold);background:#2a2512;color:var(--dw-gold-light);font-weight:600}
.dwfc-chip:disabled{opacity:.5;cursor:default}
.dwfc-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;padding:4px;border-radius:12px;background:var(--dw-field);margin-bottom:14px}
.dwfc-tab{height:36px;border:0;border-radius:8px;font:inherit;font-size:14px;cursor:pointer;background:transparent;color:var(--dw-text-4)}
.dwfc-tab[aria-selected="true"]{background:var(--dw-border);color:var(--dw-text);font-weight:600}
.dwfc-rows{display:flex;flex-direction:column;gap:14px}
/* The live rows and the hidden sizers (the other tabs' rows) share one cell: the cell is as tall as the tallest tab. */
.dwfc-lookstack{display:grid}
.dwfc-lookstack>*{grid-area:1/1;min-width:0}
.dwfc-looksizers{visibility:hidden;pointer-events:none;display:grid}
.dwfc-looksizers>*{grid-area:1/1}
.dwfc-looksizers .dwfc-sw,.dwfc-looksizers .dwfc-step{box-sizing:border-box} /* buttons are border-box; the span stand-ins must match them */
.dwfc-row{display:flex;flex-direction:column;gap:8px}
.dwfc-row[data-divider="1"]{padding-bottom:12px;border-bottom:1px solid var(--dw-bar-border)}
.dwfc-row-main{display:flex;align-items:center;gap:8px}
.dwfc-row-label{flex:1;font-size:14px;color:var(--dw-text-2)}
.dwfc-row-value{width:92px;text-align:center;font-size:13px;color:var(--dw-text-5)}
.dwfc-step{width:36px;height:36px;border-radius:10px;border:1px solid var(--dw-border-strong);background:var(--dw-surface-2);color:var(--dw-text);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;font:inherit}
.dwfc-step:hover:not(:disabled){border-color:var(--dw-gold)}
.dwfc-step:disabled{opacity:.3;cursor:default}
.dwfc-swatches{display:flex;flex-wrap:wrap;gap:6px}
.dwfc-sw{width:24px;height:24px;border-radius:50%;cursor:pointer;padding:0;border:1px solid var(--dw-border-strong);background:var(--dw-raised);color:var(--dw-text-3);font:inherit;font-size:10px;line-height:1}
.dwfc-sw[data-pending="1"]{background:repeating-linear-gradient(45deg,var(--dw-raised) 0 4px,var(--dw-surface-2) 4px 8px)}
.dwfc-sw[aria-pressed="true"]{border:2px solid var(--dw-gold-light);box-shadow:0 0 0 2px var(--dw-surface) inset;color:var(--dw-gold-pale)}
.dwfc-sw:disabled{opacity:.4;cursor:default}
.dwfc-note{margin:0;font-size:12px;color:var(--dw-text-5);line-height:1.5}

.dwfc-create{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:60px;border-radius:14px;border:0;background:var(--dw-gold);color:var(--dw-on-gold);font:inherit;cursor:pointer;width:100%;padding:6px 12px}
.dwfc-create:hover:not(:disabled){background:var(--dw-gold-light)}
.dwfc-create:disabled{background:var(--dw-disabled-bg);color:var(--dw-disabled-text);cursor:default}
.dwfc-create-t{font-weight:700;font-size:18px;display:inline-flex;align-items:center;gap:10px}
.dwfc-create-t[data-busy="1"] .dwfd-btn-spin{width:18px;height:18px}
.dwfc-create-s{font-size:12px;font-weight:500;opacity:.8}
.dwfc-name{display:flex;flex-direction:column;gap:6px}
.dwfc-name-head{display:flex;align-items:center;gap:8px}
.dwfc-name-head label{font-size:14px;font-weight:600}
.dwfc-name-row{display:flex;gap:8px}
.dwfc-name-row .dwfc-name-input{flex:1 1 auto;min-width:0;width:auto}
.dwfc-reroll{flex:none;width:48px;height:48px;border-radius:10px;border:1px solid var(--dw-border-strong);background:var(--dw-surface-2);color:var(--dw-text-2);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
.dwfc-reroll:hover:not(:disabled){border-color:var(--dw-gold);color:var(--dw-gold-light)}
.dwfc-starts{margin-left:auto;font-size:12px;color:var(--dw-text-5)}
.dwfc-name-input{height:48px;border-radius:10px;border:1px solid var(--dw-border-strong);background:var(--dw-field);color:var(--dw-text);padding:0 14px;font:inherit;font-size:18px;text-align:center;width:100%;box-sizing:border-box}
.dwfc-name-input[aria-invalid="true"]{border-color:var(--dw-err-border)}
.dwfc-err{margin:0;font-size:13px;color:var(--dw-err-text);background:var(--dw-err-bg);border:1px solid var(--dw-err-border);border-radius:8px;padding:8px 12px}

.dwfc-doll{position:relative;min-height:600px;border-radius:16px;border:1px solid var(--dw-border);background:radial-gradient(420px 340px at 50% 40%,#1d3157 0%,#0c1526 75%);overflow:hidden}
.dwfc-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab}
.dwfc-chipstatus{position:absolute;top:14px;left:14px;display:flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(12,21,38,.85);border:1px solid var(--dw-border-strong);font-size:13px;color:var(--dw-text-2);max-width:calc(100% - 28px)}
.dwfc-chipstatus[hidden]{display:none}
.dwfc-tools{position:absolute;bottom:14px;left:0;right:0;display:flex;justify-content:center;gap:8px;pointer-events:none}
.dwfc-tools .dwfc-step{pointer-events:auto}
.dwfc-drag{position:absolute;bottom:22px;right:16px;font-size:12px;color:var(--dw-text-5);pointer-events:none}

.dwfc-blurb{position:relative;display:flex}
.dwfc-blurb .dwfc-chip{width:100%}
/* Starting styles: 4 per row, every chip (Custom too) one fixed height: two lines of 12px text fit; anything longer is clipped (overflow:hidden), the popover carries the full name. The heritage chips keep the body chips' size. */
.dwfc-play .dwfc-blurb .dwfc-chip{height:46px;padding:3px 4px;font-size:12px;line-height:1.15;display:flex;align-items:center;justify-content:center;text-align:center;overflow-wrap:anywhere;overflow:hidden}
.dwfc-blurb-box{visibility:hidden;opacity:0;position:absolute;left:50%;bottom:calc(100% + 10px);transform:translateX(-50%);width:250px;max-width:calc(100vw - 32px);background:var(--dw-raised);color:var(--dw-text);border:1px solid var(--dw-border-tip);border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.5;box-shadow:0 12px 32px rgba(0,0,0,.45);transition:opacity .15s;z-index:5;text-align:left;pointer-events:none}
.dwfc-blurb[data-pos="start"] .dwfc-blurb-box{left:0;transform:none}
.dwfc-blurb[data-pos="end"] .dwfc-blurb-box{left:auto;right:0;transform:none}
.dwfc-blurb[data-below] .dwfc-blurb-box{bottom:auto;top:calc(100% + 10px)}
/* The popover follows HOVER. Keyboard focus (:focus-visible) shows it too, but a mouse click's focus does not, and while any
   chip of the section is hovered no focused one shows: never two at once. */
.dwfc-blurb:hover .dwfc-blurb-box{visibility:visible;opacity:1}
.dwfc-chips:not(:has(.dwfc-blurb:hover)) .dwfc-blurb:has(:focus-visible:not([data-mouse])) .dwfc-blurb-box{visibility:visible;opacity:1}
.dwfc-attrs{display:flex;flex-direction:column;gap:4px}
.dwfc-attr{display:grid;grid-template-columns:22px 96px minmax(0,1fr) 32px;align-items:center;gap:8px}
.dwfc-attr label{font-size:14px;color:var(--dw-text-2)}
.dwfc-attr input[type=range]{accent-color:var(--dw-gold);width:100%}
.dwfc-attr output{font-size:14px;font-weight:600;text-align:right}
.dwfc-pillbox{display:inline-flex;align-items:center;gap:6px}
.dwfc-pill{font-size:13px;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--dw-surface-2);color:var(--dw-text-3);white-space:nowrap}
.dwfc-pill[data-tone="open"]{background:#2a2512;color:var(--dw-gold-light)}
.dwfc-pill[data-tone="over"]{background:var(--dw-err-bg);color:var(--dw-err-text)}
.dwfc-skillhead{display:flex;align-items:center;gap:8px;margin-bottom:8px}
.dwfc-search{flex:1;min-width:0;position:relative}
.dwfc-search svg{position:absolute;left:10px;top:9px}
.dwfc-search input{width:100%;box-sizing:border-box;height:32px;border-radius:8px;border:1px solid var(--dw-border-strong);background:var(--dw-field);color:var(--dw-text);padding:0 10px 0 30px;font:inherit;font-size:13px}
.dwfc-skillwrap{position:relative}
.dwfc-list{max-height:420px;overflow-y:auto;border:1px solid var(--dw-bar-border);border-radius:12px;background:var(--dw-field);box-sizing:border-box}
.dwfc-ghead{position:sticky;top:0;z-index:1;display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:8px 12px;background:#13203a;border-bottom:1px solid var(--dw-bar-border);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.dwfc-ghead[data-g="specialized"]{color:var(--dw-gold-light)}
.dwfc-ghead[data-g="trained"]{color:#e8d9b0}
.dwfc-ghead[data-g="untrained"]{color:var(--dw-text-4)}
.dwfc-ghead span+span{font-weight:500;letter-spacing:0;text-transform:none;color:var(--dw-text-5)}
.dwfc-skill{display:grid;grid-template-columns:20px minmax(0,1fr) auto 32px 32px;gap:8px;align-items:center;padding:6px 12px;border-bottom:1px solid #141f35}
.dwfc-skill[data-help="1"]{background:var(--dw-surface-2)}
.dwfc-skill-name{font-size:14px;color:var(--dw-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dwfc-skill-next{font-size:12px;color:var(--dw-text-4);text-align:right;white-space:nowrap}
.dwfc-skill .dwfc-step{width:32px;height:32px}
.dwfc-ib{width:20px;height:20px;flex:none;border-radius:50%;border:1px solid var(--dw-border-tip);background:transparent;color:var(--dw-text-4);font:inherit;font-size:11px;cursor:help;padding:0}
.dwfc-nomatch{margin:0;padding:16px 12px;font-size:13px;color:var(--dw-text-5)}
.dwfc-pop{position:absolute;left:0;right:0;z-index:6;padding:12px 14px;border-radius:10px;background:var(--dw-raised);border:1px solid var(--dw-border-tip);box-shadow:0 12px 32px rgba(0,0,0,.45);font-size:13px;line-height:1.5;color:var(--dw-text-2);pointer-events:none}
.dwfc-pop[hidden]{display:none}
.dwfc-pop strong{display:block;color:var(--dw-text);margin-bottom:4px}
.dwfc-state{max-width:520px;margin:48px auto;display:flex;flex-direction:column;gap:14px;align-items:flex-start}
@media (prefers-reduced-motion:reduce){.dwfc-blurb-box{transition:none}}
`;
}

export function installCreatorStyle(doc: Document): void {
  if (doc.getElementById(CREATOR_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = CREATOR_STYLE_ID;
  style.textContent = creatorCss();
  (doc.head ?? doc.body).appendChild(style);
}
