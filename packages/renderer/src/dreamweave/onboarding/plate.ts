/**
 * DreamWeave onboarding: the boot-notice plate controls the creator uses, in the same style as F3's first-run
 * screen (files/firstRun.ts): BootNotice geometry, its button face and font, focus ring from BootNotice's style.
 */
import { BOOT_NOTICE_BUTTON_LABEL_ARGB, BOOT_NOTICE_FONT_STACK, BOOT_NOTICE_GEOMETRY, buttonFace, outlineTextShadow } from '../../boot/BootNotice.js';
import { cssFromArgb } from '../../ui/DatTextStyle.js';
import { DEFAULT_TEXT_OUTLINE_ARGB } from '../../ui/TextOutline.js';

const G = BOOT_NOTICE_GEOMETRY;
export const HALF_LINE = `${G.lineHeight / 2}px`;

export function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function para(doc: Document, text: string, cls: string, kind?: 'heading' | 'note' | 'error' | 'status'): HTMLElement {
  const e = el(doc, kind === 'heading' ? 'h2' : 'p', cls, text);
  Object.assign(e.style, { margin: `${HALF_LINE} 0 0`, font: 'inherit' });
  if (kind === 'heading') e.style.fontWeight = 'bold';
  if (kind === 'note') { e.style.opacity = '0.8'; e.style.fontSize = '14px'; }
  if (kind === 'error') e.setAttribute('role', 'alert');
  if (kind === 'status') e.setAttribute('role', 'status');
  return e;
}

/** A plate button (the first-run screen's look), keyboard-pressable, with a stable data-key for focus restore. */
export function plateButton(doc: Document, label: string, cls: string, key: string, onClick: () => void, opts: { small?: boolean; ariaLabel?: string } = {}): HTMLButtonElement {
  const btn = el(doc, 'button', `boot-notice-button ${cls}`, label);
  btn.type = 'button';
  btn.dataset.key = key;
  if (opts.ariaLabel) btn.setAttribute('aria-label', opts.ariaLabel);
  const face = (pressed: boolean): void => {
    const f = buttonFace(pressed);
    btn.style.background = f.background;
    btn.style.boxShadow = f.boxShadow;
    btn.style.textShadow = pressed ? outlineTextShadow(DEFAULT_TEXT_OUTLINE_ARGB) : 'none';
  };
  const h = opts.small ? 24 : G.buttonHeight;
  Object.assign(btn.style, {
    boxSizing: 'border-box', minWidth: opts.small ? '28px' : `${G.buttonWidth}px`, height: `${h}px`,
    padding: `0 ${opts.small ? 6 : G.buttonLabelMargin + 5}px`, border: 'none', borderRadius: '0', margin: `${HALF_LINE} ${HALF_LINE} 0 0`,
    font: `${opts.small ? 14 : 16}px/${h}px ${BOOT_NOTICE_FONT_STACK}`, color: cssFromArgb(BOOT_NOTICE_BUTTON_LABEL_ARGB),
    cursor: 'pointer', whiteSpace: 'nowrap',
  });
  face(false);
  btn.addEventListener('mousedown', () => face(true));
  btn.addEventListener('mouseup', () => face(false));
  btn.addEventListener('mouseleave', () => face(false));
  btn.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') face(true); });
  btn.addEventListener('keyup', () => face(false));
  btn.addEventListener('click', () => { if (!btn.disabled) onClick(); });
  return btn;
}

export function setDisabled(btn: HTMLButtonElement, disabled: boolean): void {
  btn.disabled = disabled;
  btn.style.opacity = disabled ? '0.5' : '1';
  btn.style.cursor = disabled ? 'default' : 'pointer';
}

/** Plain form controls on the plate: readable on the dark plate, inheriting its font. */
export function styleField(e: HTMLElement): void {
  Object.assign(e.style, { font: `15px ${BOOT_NOTICE_FONT_STACK}`, color: '#111', background: '#e8e2cf', border: '1px solid #6b5a3a', padding: '2px 4px' });
}
