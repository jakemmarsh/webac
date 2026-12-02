/**
 * Enhanced Graphics: the "Applying graphics" indicator shown while a preset change takes effect.
 *
 * A preset change recompiles every retail program: install.ts sets a new shader extension, which marks
 * every patched material `needsUpdate` (RetailLighting.setRetailShaderExtension), and three compiles the
 * new programs synchronously inside the next SceneManager.render(). Going from Classic to an Enhanced
 * preset can block the main thread for several seconds, with nothing on screen saying why.
 *
 * So the change is not applied at once. The overlay goes into the DOM first, and the change waits two
 * animation frames, so the browser has painted the overlay before the blocking frame starts. After the
 * change, the overlay stays for two more frames: the first is the game frame that compiles, the second
 * runs once that frame has finished. The spinner turns with a CSS transform animation, which the
 * compositor runs on its own, so it keeps turning while the main thread is blocked.
 *
 * Frame order: main.ts's animate() asks for its next frame first thing in every frame, so a callback
 * asked for from a click handler (between frames) runs after that frame's game render.
 *
 * Several picks before the change lands: the last one wins and there is still one overlay.
 */

export const GFX_SWITCH_INDICATOR_ID = 'dw-gfx-switch-indicator';
export const GFX_SWITCH_INDICATOR_TEXT = 'Applying graphics settings...';
const STYLE_ID = 'dw-gfx-switch-indicator-style';

/** Frames to wait after showing the overlay before applying (so it is painted first). */
export const FRAMES_BEFORE_APPLY = 2;
/** Frames to keep the overlay after applying (the compiling frame, then one after it). */
export const FRAMES_AFTER_APPLY = 2;

export interface GfxSwitchDeps {
  /** Where the overlay goes; null runs the change at once with no overlay. */
  doc: Document | null;
  /** Default: the document's window requestAnimationFrame. */
  raf?: (cb: () => void) => unknown;
}

/** Apply `change` behind the overlay. `done` runs right after `change` (GameUI repaints the Options row there). */
export interface GfxSwitchScheduler {
  (change: () => void, done?: () => void): void;
  /** Whether a change is waiting for its frames (picked but not yet applied). */
  readonly pending: boolean;
}

export function createGfxSwitchScheduler(deps: GfxSwitchDeps): GfxSwitchScheduler {
  let pending: { change: () => void; done?: () => void } | null = null;

  const raf = (cb: () => void): void => {
    const r = deps.raf ?? deps.doc?.defaultView?.requestAnimationFrame?.bind(deps.doc.defaultView);
    if (r) r(cb);
    else setTimeout(cb, 16);
  };
  const afterFrames = (n: number, cb: () => void): void => {
    if (n <= 0) { cb(); return; }
    raf(() => afterFrames(n - 1, cb));
  };

  const schedule = (change: () => void, done?: () => void): void => {
    const doc = deps.doc;
    if (!doc || !doc.body) {
      change();
      done?.();
      return;
    }
    const waiting = pending !== null;
    pending = { change, done };
    showIndicator(doc);
    if (waiting) return; // the wait already under way applies the latest pick
    afterFrames(FRAMES_BEFORE_APPLY, () => {
      const job = pending;
      pending = null;
      // Hide first in line, so a throwing change or repaint cannot strand the overlay. A pick made while
      // this one compiles is still pending when the hide runs (its apply is two frames behind), and keeps it.
      afterFrames(FRAMES_AFTER_APPLY, () => { if (pending === null) hideIndicator(doc); });
      try {
        job?.change();
      } finally {
        job?.done?.();
      }
    });
  };
  return Object.defineProperty(schedule, 'pending', { get: () => pending !== null }) as GfxSwitchScheduler;
}

function showIndicator(doc: Document): void {
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `@keyframes dw-gfx-spin { to { transform: rotate(360deg); } }
#${GFX_SWITCH_INDICATOR_ID} .dw-gfx-spinner { animation: dw-gfx-spin 0.9s linear infinite; will-change: transform; }`;
    (doc.head ?? doc.body).appendChild(style);
  }
  if (doc.getElementById(GFX_SWITCH_INDICATOR_ID)) return;
  const box = doc.createElement('div');
  box.id = GFX_SWITCH_INDICATOR_ID;
  box.setAttribute('role', 'status');
  box.setAttribute('aria-live', 'polite');
  Object.assign(box.style, {
    position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', zIndex: '100000',
    display: 'flex', alignItems: 'center', gap: '12px', padding: '14px 20px',
    background: 'rgba(8, 10, 16, 0.88)', border: '1px solid rgba(200, 170, 110, 0.6)', borderRadius: '4px',
    color: '#e8dcc0', font: '14px sans-serif', pointerEvents: 'none', boxShadow: '0 4px 18px rgba(0, 0, 0, 0.6)',
  });
  const spinner = doc.createElement('div');
  spinner.className = 'dw-gfx-spinner';
  Object.assign(spinner.style, {
    width: '20px', height: '20px', boxSizing: 'border-box', borderRadius: '50%',
    border: '3px solid rgba(232, 220, 192, 0.25)', borderTopColor: '#e8dcc0',
  });
  const text = doc.createElement('span');
  text.textContent = GFX_SWITCH_INDICATOR_TEXT;
  box.append(spinner, text);
  doc.body.appendChild(box);
}

function hideIndicator(doc: Document): void {
  doc.getElementById(GFX_SWITCH_INDICATOR_ID)?.remove();
}
