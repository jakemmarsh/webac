/**
 * The select screen's styles (CharacterSelect.dc.html, translated to classes). Installed once by the view, on top of
 * the kit's tokens. The fit rules key off `data-fit` on the front door root (set by the view from `fitMode`; the creator
 * uses its own `creatorFitMode`), so from 1100 x 640 up the screen fills the window height and only the card list scrolls.
 */
import { FRONT_DOOR_ROOT_ID } from '../kit.js';

export const SELECT_STYLE_ID = 'dreamweave-front-door-select-style';
const R = `#${FRONT_DOOR_ROOT_ID}[data-view="character"]`;

export function selectCss(): string {
  return `
${R} .dwfd-waves{display:none}
${R} .dwfd-main{max-width:1360px;padding:16px clamp(16px,3vw,40px) 40px}
${R}[data-fit="fit"]{overflow:hidden}
${R}[data-fit="fit"] .dwfd-page{height:100%;min-height:0;display:flex;flex-direction:column}
${R}[data-fit="fit"] .dwfd-page>div{flex:none}
${R}[data-fit="fit"] .dwfd-main{flex:1 1 0;min-height:0;width:100%;box-sizing:border-box;padding-bottom:20px}

.dwfs{display:flex;flex-direction:column}
.dwfs-h1{margin:0 0 20px;font-family:var(--dw-font-display);font-weight:600;font-size:32px;line-height:1.2}
.dwfs-cols{display:flex;flex-wrap:wrap;gap:24px;align-items:stretch}
.dwfs-list{flex:1 1 320px;min-width:0;display:flex;flex-direction:column;gap:10px}
.dwfs-stage{flex:2 1 520px;min-width:0;display:flex;flex-direction:column;gap:16px}
.dwfs-h2{margin:0 0 4px;font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--dw-gold-light)}
.dwfs-cards{padding:3px;margin:-3px;display:flex;flex-direction:column;gap:10px;scrollbar-width:thin;scrollbar-color:var(--dw-border-strong) transparent}
.dwfs-card{display:block;width:100%;box-sizing:border-box;text-align:left;padding:16px;border-radius:12px;cursor:pointer;font:inherit;color:inherit;border:1px solid var(--dw-border);background:var(--dw-surface)}
.dwfs-card:hover:not([aria-disabled="true"]){border-color:var(--dw-border-tip)}
.dwfs-card[aria-checked="true"]{border-color:var(--dw-gold);background:#2a2512}
.dwfs-card[aria-disabled="true"]{cursor:default;opacity:.55}
.dwfs-card[aria-disabled="true"]:hover{border-color:var(--dw-border)}
.dwfs-card-top{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.dwfs-card-name{font-weight:600;font-size:17px;color:var(--dw-text);overflow-wrap:anywhere}
.dwfs-card-level{font-size:13px;color:var(--dw-gold-light);white-space:nowrap}
.dwfs-card-detail{display:block;font-size:13px;color:var(--dw-text-4);margin-top:4px}
.dwfs-card-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 10px;font-size:12px;color:var(--dw-text-5);margin-top:6px}
.dwfs-card-bonus{color:var(--dw-gold-light)}
.dwfs-card-gone{display:block;font-size:13px;color:var(--dw-text-4);margin-top:4px;font-style:italic}
.dwfs-create{display:flex;align-items:center;justify-content:center;gap:8px;min-height:56px;width:100%;box-sizing:border-box;border-radius:12px;border:1px dashed var(--dw-border-tip);background:transparent;color:var(--dw-text-2);font:inherit;font-size:15px;cursor:pointer}
.dwfs-create:hover:not(:disabled){border-color:var(--dw-gold);color:var(--dw-gold-pale)}
.dwfs-create:disabled{opacity:.5;cursor:default}
.dwfs-create svg{stroke:currentColor}
.dwfs-doll{position:relative;min-height:520px;flex:1;border-radius:16px;border:1px solid var(--dw-border);background:radial-gradient(460px 360px at 50% 40%,#1d3157 0%,#0c1526 75%);overflow:hidden}
.dwfs-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab}
.dwfs-title{position:absolute;top:20px;left:24px;right:280px;pointer-events:none}
.dwfs-title-name{font-family:var(--dw-font-display);font-size:30px;font-weight:600;line-height:1.15;overflow-wrap:anywhere}
.dwfs-title-sub{font-size:14px;color:var(--dw-text-3);margin-top:4px}
.dwfs-bonus{position:absolute;top:20px;right:20px;max-width:240px;box-sizing:border-box;padding:12px 14px;border-radius:12px;background:rgba(42,37,18,.9);border:1px solid var(--dw-gold);pointer-events:none}
.dwfs-bonus[hidden]{display:none}
.dwfs-bonus-head{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--dw-gold-light)}
.dwfs-bonus-value{font-size:20px;font-weight:700;margin-top:4px;line-height:1.25}
.dwfs-bonus-sub{font-size:12px;color:#e8d9b0;margin-top:2px}
.dwfs-chip{position:absolute;left:24px;bottom:68px;display:flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(12,21,38,.85);border:1px solid var(--dw-border-strong);font-size:13px;color:var(--dw-text-2);max-width:calc(100% - 48px)}
.dwfs-chip[hidden]{display:none}
.dwfs-gearnote{position:absolute;left:24px;bottom:72px;font-size:13px;color:var(--dw-text-4);max-width:calc(100% - 48px)}
.dwfs-gearnote[hidden]{display:none}
.dwfs-tools{position:absolute;bottom:14px;left:24px;display:flex;gap:8px}
.dwfs-step{width:40px;height:40px;border-radius:10px;border:1px solid var(--dw-border-strong);background:var(--dw-surface-2);color:var(--dw-text);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
.dwfs-step:hover{border-color:var(--dw-gold)}
.dwfs-foot{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
.dwfs-last{font-size:14px;color:var(--dw-text-5)}
.dwfs-playbox{display:flex;flex-direction:column;align-items:flex-start;margin-bottom:4px}
.dwfs-play{height:56px;padding:0 48px;border-radius:14px;border:0;background:var(--dw-gold);color:var(--dw-on-gold);font:inherit;font-weight:700;font-size:19px;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dwfs-play:hover:not(:disabled){background:var(--dw-gold-light)}
.dwfs-play:disabled{background:var(--dw-disabled-bg);color:var(--dw-disabled-text);cursor:not-allowed}
.dwfs-wait{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:10px;font-size:14px;color:var(--dw-text-2)}
.dwfs-wait[data-active="1"]{margin-top:6px}
.dwfs-openfiles{border:0;background:transparent;padding:0;font:inherit;color:var(--dw-gold-light);cursor:pointer;text-decoration:underline}
.dwfs-openfiles:hover{color:var(--dw-gold-pale)}
.dwfs-openfiles[hidden]{display:none}
.dwfs-note{margin:0;font-size:13px;color:var(--dw-text-5);text-align:center}
.dwfs-sil{position:absolute;left:50%;top:50%;transform:translate(-50%,-48%);height:84%;width:auto;pointer-events:none}
.dwfs-notice{margin:0 0 14px}
.dwfs-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:15px;color:var(--dw-text-4)}
.dwfs-empty[hidden]{display:none}

${R}[data-fit="fit"] .dwfs{height:100%}
${R}[data-fit="fit"] .dwfs-cols{flex:1 1 0;min-height:0;flex-wrap:nowrap}
${R}[data-fit="fit"] .dwfs-list{min-height:0}
${R}[data-fit="fit"] .dwfs-cards{flex:0 1 auto;min-height:0;overflow-y:auto}
${R}[data-fit="fit"] .dwfs-stage{min-height:0}
${R}[data-fit="fit"] .dwfs-doll{min-height:0}
${R}[data-compact="1"] .dwfs-h1{font-size:26px;margin-bottom:10px}
${R}[data-compact="1"] .dwfs-cols{gap:16px}
${R}[data-compact="1"] .dwfs-card{padding:10px 14px}
${R}[data-compact="1"] .dwfs-cards{gap:8px}
${R}[data-compact="1"] .dwfs-create{min-height:44px}
${R}[data-compact="1"] .dwfs-stage{gap:10px}
${R}[data-compact="1"] .dwfs-play{height:48px;font-size:17px}
${R}[data-compact="1"] .dwfs-title-name{font-size:24px}
@media (max-width:640px){.dwfs-title{right:20px}.dwfs-bonus{position:static;max-width:none;margin:84px 16px 0}}
@media (prefers-reduced-motion:reduce){.dwfs-card{transition:none}}
`;
}

export function installSelectStyle(doc: Document): void {
  if (doc.getElementById(SELECT_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = SELECT_STYLE_ID;
  style.textContent = selectCss();
  (doc.head ?? doc.body).appendChild(style);
}
