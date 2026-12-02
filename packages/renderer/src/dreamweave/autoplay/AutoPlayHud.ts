/**
 * DreamWeave auto-play HUD: the upper-left Automations icon, the hover tray of toggle icons (Fight, and Patrol when
 * given), and the light that circles the icon's border while any automation is on.
 *
 * One small DOM root on body, fixed in the upper-left under the status indicators (#hud-indicators is a 150x30 strip
 * at the HUD's top-left; the vitals plate is centred at the top, the radar top-right, chat along the bottom, so the
 * 36px / 8px corner is free). A row of square icons: Automations first; `extraIcons` (Abilities, Market) follow.
 * Z order: the HUD toolbar tier, so the chat band sits under it and every panel (1000+) and the tips card over it.
 *
 * Keys: a button that keeps focus swallows WASD (the movement keys), and moving is what stops automation, so every
 * button is blurred right after its click.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';

export const AUTO_HUD_ROOT_ID = 'dw-autoplay-hud';
const STYLE_ID = 'dw-autoplay-hud-style';
const ACTIVE_CLASS = 'dw-autoplay-active';

export interface AutoPlayHudDeps {
  setFight(on: boolean): void;
  /** Task 5: the Patrol button renders only when this is given. */
  setPatrol?(on: boolean): void;
  /** Icons that sit after Automations in the row (Abilities, Market). */
  extraIcons?: HTMLElement[];
}

export interface AutoPlayHud {
  render(s: { fight: boolean; patrol: boolean }): void;
  /** Shown in the world, hidden in portal space and before the world. Cheap to call every frame. */
  setVisible(on: boolean): void;
  dispose(): void;
}

const COG_PLAY_SVG =
  '<svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false">'
  + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M13.5 3h5l.8 3.3 2.2 1 2.9-1.8 3.5 3.5-1.8 2.9 1 2.2L30 14v5l-3.3.8-1 2.2 1.8 2.9-3.5 3.5-2.9-1.8-2.2 1-.8 3.3h-5l-.8-3.3-2.2-1-2.9 1.8-3.5-3.5 1.8-2.9-1-2.2L2 19v-5l3.3-.8 1-2.2-1.8-2.9 3.5-3.5 2.9 1.8 2.2-1z"/>'
  + '<path fill="currentColor" d="M13 11.5v9l8-4.5z"/></svg>';

const SWORD_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false">'
  + '<path fill="currentColor" d="M26 3l3 3-12.5 14.5-3-3zM11.5 18.5l2 2-1.5 1.5 3 3-1.5 1.5-3-3-2.5 2.5-2-2L8 21.5l-1.5-1.5 1.5-1.5 3 3z"/></svg>';

/** Patrol: a pair of footprints (owner: feet). */
const PATROL_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false"><g fill="currentColor">'
  + '<ellipse cx="10" cy="13" rx="3.6" ry="6"/><ellipse cx="10.4" cy="22.5" rx="2.6" ry="2.4"/>'
  + '<ellipse cx="22" cy="8" rx="3.6" ry="6"/><ellipse cx="21.6" cy="17.5" rx="2.6" ry="2.4"/></g></svg>';

function css(): string {
  const r = `#${AUTO_HUD_ROOT_ID}`;
  return `
${r}{--dw-panel:#16140a;--dw-edge:#c9a04a;--dw-edge-hi:#e4cc83;--dw-text:#e9e1c8;
  position:fixed;top:36px;left:8px;display:flex;gap:6px;align-items:flex-start;pointer-events:none;font:13px/1.3 Inter,system-ui,sans-serif;color:var(--dw-text)}
${r}[hidden]{display:none}
${r} .dwap-slot{position:relative;pointer-events:auto}
${r} .dwap-icon{position:relative;display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:36px;height:36px;padding:0;margin:0;
  background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:6px;color:var(--dw-edge-hi);overflow:hidden;font:inherit}
${r} .dwap-icon:hover,${r} .dwap-icon:focus-visible{color:#fff3c4;border-color:var(--dw-edge-hi)}
${r} .dwap-icon>.dwap-art{position:relative;z-index:2;display:flex}
${r} .dwap-light{position:absolute;left:50%;top:50%;width:90px;height:90px;margin:-45px 0 0 -45px;z-index:0;opacity:0;pointer-events:none;
  background:conic-gradient(from 0deg,transparent 0deg,transparent 250deg,rgba(228,204,131,.0) 270deg,#ffe9a0 345deg,#fff7d6 360deg)}
${r} .dwap-icon::after{content:"";position:absolute;inset:2px;z-index:1;border-radius:4px;background:var(--dw-panel);pointer-events:none}
${r}.${ACTIVE_CLASS} .dwap-auto .dwap-light{opacity:1;animation:dwap-spin 2.4s linear infinite}
${r}.${ACTIVE_CLASS} .dwap-auto{box-shadow:0 0 8px rgba(228,204,131,.55)}
@keyframes dwap-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){${r}.${ACTIVE_CLASS} .dwap-auto .dwap-light{animation:none}}
${r} .dwap-tray{position:absolute;left:0;top:100%;padding-top:6px}
${r} .dwap-tray[hidden]{display:none}
${r} .dwap-tray-in{display:flex;gap:6px;padding:6px;background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
${r} .dwap-toggle{box-sizing:border-box;width:36px;height:36px;padding:0;display:flex;align-items:center;justify-content:center;background:var(--dw-panel);
  border:1px solid rgba(201,160,74,.35);border-radius:6px;color:rgba(233,225,200,.45)}
${r} .dwap-toggle[aria-pressed="true"]{color:var(--dw-edge-hi);border-color:var(--dw-edge-hi);box-shadow:0 0 9px rgba(228,204,131,.7),inset 0 0 6px rgba(228,204,131,.25)}
${r} .dwap-toggle:hover{color:var(--dw-text);border-color:var(--dw-edge)}
/* The engine's window-wide cursor is "html * {cursor: ... !important}"; a hand over the controls wins by specificity. */
html ${r} button{cursor:pointer!important}
`;
}

export function createAutoPlayHud(doc: Document, host: HTMLElement, deps: AutoPlayHudDeps): AutoPlayHud {
  const win = doc.defaultView;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css();
    (doc.head ?? doc.body).appendChild(style);
  }
  const reduced = (): boolean => { try { return !!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

  const root = doc.createElement('div');
  root.id = AUTO_HUD_ROOT_ID;
  root.style.zIndex = zLayer(ZLayer.HUD_TOOLBAR);
  root.hidden = true;

  const slot = doc.createElement('div');
  slot.className = 'dwap-slot';
  const icon = doc.createElement('button');
  icon.type = 'button';
  icon.className = 'dwap-icon dwap-auto';
  icon.setAttribute('aria-label', 'Automations');
  icon.title = 'Automations';
  icon.setAttribute('aria-haspopup', 'true');
  icon.setAttribute('aria-expanded', 'false');
  const light = doc.createElement('span');
  light.className = 'dwap-light';
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = COG_PLAY_SVG;
  icon.append(light, art);

  const tray = doc.createElement('div');
  tray.className = 'dwap-tray';
  tray.hidden = true;
  const trayIn = doc.createElement('div');
  trayIn.className = 'dwap-tray-in';
  tray.appendChild(trayIn);

  let state = { fight: false, patrol: false };
  const toggles: Array<{ el: HTMLButtonElement; get(): boolean; set(on: boolean): void }> = [];
  function addToggle(label: string, svg: string, cls: string, get: () => boolean, set: (on: boolean) => void): void {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `dwap-toggle ${cls}`;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.setAttribute('aria-pressed', 'false');
    b.innerHTML = svg;
    b.addEventListener('click', () => { set(!get()); b.blur(); });
    trayIn.appendChild(b);
    toggles.push({ el: b, get, set });
  }
  addToggle('Fight now', SWORD_SVG, 'dwap-fight', () => state.fight, (on) => deps.setFight(on));
  const setPatrol = deps.setPatrol;
  if (setPatrol) addToggle('Patrol', PATROL_SVG, 'dwap-patrol', () => state.patrol, (on) => setPatrol(on));

  function open(on: boolean): void {
    tray.hidden = !on;
    icon.setAttribute('aria-expanded', on ? 'true' : 'false');
  }
  // The tray is open while hovered or pinned by a click. A tap fires an emulated mouseenter and then the click, so the click
  // must pin (never toggle against the hover-open state); an outside pointerdown or Escape releases both.
  let hovering = false;
  let pinned = false;
  const sync = (): void => open(hovering || pinned);
  slot.addEventListener('mouseenter', () => { hovering = true; sync(); });
  slot.addEventListener('mouseleave', () => { hovering = false; sync(); });
  icon.addEventListener('click', () => { if (pinned) { pinned = false; hovering = false; } else { pinned = true; } sync(); icon.blur(); });
  const onOutside = (e: Event): void => {
    if (!pinned && !hovering) return;
    if (e.target instanceof (win?.Node ?? Node) && slot.contains(e.target as Node)) return;
    pinned = false; hovering = false; sync();
  };
  doc.addEventListener('pointerdown', onOutside, true);
  // Escape closes the tray while a control inside has focus; it is not otherwise bound.
  slot.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Escape') { pinned = false; hovering = false; sync(); } });

  slot.append(icon, tray);
  root.appendChild(slot);
  for (const el of deps.extraIcons ?? []) {
    const s = doc.createElement('div');
    s.className = 'dwap-slot';
    s.appendChild(el);
    root.appendChild(s);
  }
  host.appendChild(root);

  function render(s: { fight: boolean; patrol: boolean }): void {
    state = { fight: s.fight, patrol: s.patrol };
    for (const t of toggles) t.el.setAttribute('aria-pressed', t.get() ? 'true' : 'false');
    const on = s.fight || s.patrol;
    root.classList.toggle(ACTIVE_CLASS, on);
    // Static under prefers-reduced-motion: the light stays lit but does not turn.
    light.style.animationName = on && reduced() ? 'none' : '';
  }

  return {
    render,
    setVisible(on: boolean): void { if (root.hidden === on) { root.hidden = !on; if (!on) { pinned = false; hovering = false; sync(); } } },
    dispose(): void { doc.removeEventListener('pointerdown', onOutside, true); root.remove(); },
  };
}
